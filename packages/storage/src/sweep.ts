import type { RevisionedClass } from "@openconditions/core/server";
import { REPORT_ADMISSION_WINDOW_MS, type Registry } from "@openconditions/model";
import type postgres from "postgres";
import { ATTEMPT_AUTHORIZED } from "./attempt-authority.js";
import { updateCanonicalView } from "./canonical-view.js";
import { isLockTimeout } from "./db-timeouts.js";
import { PEER_LAPSED, PEER_LIVENESS_LAPSE_SEC, recordLapsedCopies } from "./federation-lapse.js";
import { refreshFused } from "./fused-rows.js";
import {
  CROWD_SOURCE_ID,
  openSourcePublication,
  publishSources,
  type SourcePublication,
} from "./publication.js";
import { removeRows } from "./published-rows.js";
import { tombstoneRecords } from "./write-records.js";

export interface SweepOptions {
  registry: Registry;
  /** This instance's id: only its own feed records depend on its polling. */
  instanceId: string;
  now: string;
  /**
   * A feed record is expired once its source has had no successful poll for
   * this long, or for twice the slowest interval its last success was admitted
   * with, whichever is longer: a feed whose snapshot is fetched once a day keeps
   * its records while that snapshot holds, however its faster roles fare.
   */
  maxAgeSec: number;
  /** How long a tombstoned record and its revisions are kept for the history API (see `pruneRevisions` for a live one's). */
  historyDays: number;
  /**
   * How long a peer that sends liveness may stay silent about a source before
   * its copies of the source end (default {@link PEER_LIVENESS_LAPSE_SEC}).
   */
  peerLapseSec?: number;
  /** The last step of every transaction that ends records: throws where the caller may not any more. */
  guard?: (tx: postgres.TransactionSql) => Promise<void>;
}

export interface SweepCounts {
  /** Records tombstoned because their own expiry passed. */
  expired: number;
  /** Feed records tombstoned because their source stopped polling. */
  orphaned: number;
  /** Peers' copies tombstoned because the peer fell silent about their source. */
  lapsed: number;
  /** Tombstoned records purged, with their revisions. */
  purged: number;
  /** On-demand rows (records and series) deleted at expiry. */
  dropped: number;
  /** Crowd readings whose report's lifetime ended, marked expired. */
  crowdExpired: number;
  /** Series of transient properties deleted once their reading expired. */
  transient: number;
  /** Crowd reporters deleted after {@link REPORTER_RETENTION_MONTHS} without activity. */
  reporters: number;
  /** Token quota rows of an epoch that has ended. */
  tokenQuotas: number;
  /** Spent-token rows a day past the token's own expiry. */
  spentTokens: number;
  /** Federation erasure facts past their retention. */
  federationTombstones: number;
  /**
   * Passes over a source, or retention batches, left to the next sweep: a
   * lock was held past `lock_timeout`.
   */
  busy: number;
}

/**
 * How long a crowd reporter is kept once both its last enrollment and its
 * entitlement lie behind it: a reporter that has not enrolled for this long
 * is deleted, and enrolling again starts a new reporter.
 */
export const REPORTER_RETENTION_MONTHS = 12;

/**
 * Rows one retention delete takes. Each batch is its own statement and
 * transaction, so a sweep holds its row locks only for one batch, and a
 * reporter's cascade touches its own votes, refusals, quotas and evidence.
 */
const RETENTION_BATCH = 500;

/** How long a spent token is kept past its expiry, for clocks that disagree. */
const SPENT_TOKEN_MARGIN = "1 day";

const CLASSES: readonly RevisionedClass[] = ["situation", "feature", "offer"];

/** A live, bulk record whose own expiry has passed. ($1 = now) */
const EXPIRED = `r.tombstoned_at IS NULL AND r.access_mode = 'bulk' AND r.expires_at < $1`;

/**
 * A live record of this instance's feeds whose source has had no successful
 * poll for the max age and is not polling now: a national register's first
 * publish may run past the max age, and its source is not gone while it does. A
 * poll that lost its authority publishes nothing, so it holds nothing up.
 * ($1 = now, $2 = instance id, $3 = max age in seconds)
 */
const ORPHANED = `r.tombstoned_at IS NULL AND r.instance_id = $2 AND r.origin IN ('feed', 'derived')
  AND NOT EXISTS (
    SELECT 1 FROM conditions.source_status ss
     WHERE ss.source = r.source_id
       AND ss.last_success_at >= $1::timestamptz - make_interval(
             secs => GREATEST($3::int, 2 * COALESCE(ss.accepted_slowest_cadence_sec, 0))))
  AND NOT EXISTS (
    SELECT 1 FROM conditions.source_poll_attempt a
     WHERE a.source = r.source_id AND a.outcome = 'running' AND ${ATTEMPT_AUTHORIZED})`;

/**
 * Ends what should no longer be served, without losing its history:
 *  - a record whose `freshness.expiresAt` has passed is tombstoned `expired`
 *    (a crowd report's lifetime, a feed's own expiry);
 *  - a feed record of this instance whose source has had no successful poll
 *    for `maxAgeSec` (twice its slowest interval when longer), and is not
 *    polling now, is tombstoned `expired` — a still-polling source ends
 *    its records itself, by leaving them out of its snapshot;
 *  - a peer's copy without an expiry, of a peer that sends liveness of its
 *    source but has been silent about it past the lapse window, is
 *    tombstoned `expired` at the peer's revision and noted, so the peer's
 *    returning liveness brings it back ({@link restoreLapsedCopies});
 *  - a record tombstoned more than `historyDays` ago is purged with its
 *    revisions, effects, components, bindings, crowd evidence and votes;
 *  - an on-demand row is deleted at expiry: it was a cache, with no history;
 *  - a series of a transient property (one reading of one instant, such as
 *    a fire pixel) is deleted once its reading expired, bulk or on demand:
 *    nothing else would ever end it. Its history row stays until its
 *    partition is dropped;
 *  - a crowd reading whose report's lifetime ended is marked `expired`, and
 *    the fused rows it fed are recomputed without it. Its series row stays:
 *    it is what the reading's history is read back through;
 *  - crowd and federation bookkeeping past its retention is deleted (see
 *    {@link sweepRetention}): inactive reporters with what they left,
 *    token quotas of ended epochs, spent tokens past their expiry and
 *    expired erasure facts.
 * A feature that ends or goes leaves the canonical view with it. A declared validity end is never a reason: a source that still publishes
 * an ended record keeps it, and reads filter by time. Every tombstone and
 * delete of a record is chosen and written under its source's advisory lock,
 * like any other write, so a poll or a confirmation in between is never
 * undone; the crowd and federation bookkeeping uses row locks instead (see
 * {@link sweepRetention}).
 */
export async function sweepRecords(sql: postgres.Sql, opts: SweepOptions): Promise<SweepCounts> {
  const counts: SweepCounts = {
    expired: 0,
    orphaned: 0,
    lapsed: 0,
    purged: 0,
    dropped: 0,
    crowdExpired: 0,
    transient: 0,
    reporters: 0,
    tokenQuotas: 0,
    spentTokens: 0,
    federationTombstones: 0,
    busy: 0,
  };
  const busy = () => counts.busy++;
  const params = [opts.now, opts.instanceId, opts.maxAgeSec];
  const relink = (publication: SourcePublication, sourceId: string, featureIds: string[]) =>
    updateCanonicalView(
      publication,
      opts.registry,
      { sourceId, featureIds, observations: [] },
      opts,
    );
  const tombstone =
    (cls: RevisionedClass) =>
    async (publication: SourcePublication, ids: string[], sourceId: string) => {
      await tombstoneRecords(publication, sourceId, cls, ids, "expired", opts);
      if (cls === "feature") await relink(publication, sourceId, ids);
    };
  const removeSeries = (publication: SourcePublication, ids: string[], sourceId: string) =>
    removeRows(publication, sourceId, "observation_latest", ids, { ended: true });
  // A record's graph bindings, crowd evidence and votes have no foreign key
  // to it: they go with it.
  const removeRecords =
    (cls: RevisionedClass) =>
    async (publication: SourcePublication, ids: string[], sourceId: string) => {
      const { tx } = publication;
      for (const table of [
        "record_segment",
        "record_binding",
        "binding_queue",
        "report_evidence",
        "federation_lapsed_copy",
      ]) {
        await tx.unsafe(
          `DELETE FROM conditions.${table} WHERE record_class = $1 AND record_id = ANY($2::text[])`,
          [cls, ids],
        );
      }
      await tx.unsafe(
        `DELETE FROM conditions.sub_claim WHERE subject_class = $1 AND subject_id = ANY($2::text[])`,
        [cls, ids],
      );
      await removeRows(publication, sourceId, cls, ids, { ended: true });
    };
  const dropOnDemand =
    (cls: RevisionedClass) =>
    async (publication: SourcePublication, ids: string[], sourceId: string) => {
      await removeRecords(cls)(publication, ids, sourceId);
      if (cls === "feature") await relink(publication, sourceId, ids);
    };
  const end = (
    rows: { table: string; key: string },
    where: string,
    values: Parameters<typeof perSource>[4],
    act: Parameters<typeof perSource>[5],
    batch?: number,
  ) =>
    perSource(
      sql,
      busy,
      rows,
      where,
      values,
      async (publication, ids, sourceId) => {
        await act(publication, ids, sourceId);
        await opts.guard?.(publication.tx);
      },
      batch,
    );
  for (const cls of CLASSES) {
    const rows = { table: cls, key: "id" };
    counts.dropped += await end(rows, ON_DEMAND_EXPIRED, [opts.now], dropOnDemand(cls));
    counts.expired += await end(rows, EXPIRED, [opts.now], tombstone(cls));
    counts.orphaned += await end(rows, ORPHANED, params, tombstone(cls));
    counts.lapsed += await end(
      rows,
      PEER_LAPSED,
      [opts.now, opts.instanceId, opts.peerLapseSec ?? PEER_LIVENESS_LAPSE_SEC],
      async (publication, ids, sourceId) => {
        await tombstone(cls)(publication, ids, sourceId);
        await recordLapsedCopies(publication.tx, cls, ids, opts.now);
      },
    );
    counts.purged += await end(rows, PURGEABLE, [opts.now, opts.historyDays], removeRecords(cls));
  }
  const series = { table: "observation_latest", key: "series_id" };
  counts.dropped += await end(series, ON_DEMAND_EXPIRED, [opts.now], removeSeries);
  const transient = opts.registry
    .properties()
    .filter((p) => p.transient)
    .map((p) => p.code);
  if (transient.length > 0) {
    counts.transient = await end(
      series,
      TRANSIENT_EXPIRED,
      [opts.now, transient],
      removeSeries,
      TRANSIENT_BATCH,
    );
  }
  try {
    counts.crowdExpired = await expireCrowdObservations(sql, opts);
  } catch (err) {
    if (!isLockTimeout(err)) throw err;
    busy();
  }
  await pruneObservationEvidence(sql, opts, busy);
  Object.assign(counts, await sweepRetention(sql, opts.now, busy));
  return counts;
}

/**
 * Deletes crowd and federation bookkeeping past its retention:
 *  - a reporter whose `last_active_at` and `entitlement_expires_at` both lie
 *    more than {@link REPORTER_RETENTION_MONTHS} before `now`. Both columns
 *    are NOT NULL, so neither stands for "unknown"; the delete strips the
 *    reporter's key from what it reported (its trigger), takes its votes,
 *    refusals and token quotas with it and clears its key from the evidence
 *    it gave (the foreign keys' actions). Its block-list entry stays, so the
 *    key enrolls blocked again;
 *  - a token quota row whose epoch, a UTC day, has ended. An epoch of
 *    another form is left alone; it goes with its reporter;
 *  - a spent-token row a day past `expires_at`, its token's own expiry: the
 *    day covers a contributions service whose clock runs behind this one,
 *    which would still redeem the token until its own clock passes the
 *    expiry;
 *  - a federation erasure fact past `expires_at`.
 * Each runs in batches of {@link RETENTION_BATCH} rows, skipping rows another
 * transaction holds (the next sweep takes them); a batch that meets a lock
 * held past `lock_timeout` is left to the next sweep and counted by `busy`.
 */
async function sweepRetention(
  sql: postgres.Sql,
  now: string,
  busy: () => void,
): Promise<
  Pick<SweepCounts, "reporters" | "tokenQuotas" | "spentTokens" | "federationTombstones">
> {
  const federationTombstones = await deleteInBatches(
    sql,
    busy,
    "federation_tombstone",
    ["record_id_hash", "peer_instance_id"],
    `expires_at < $1`,
    [now],
  );
  const spentTokens = await deleteInBatches(
    sql,
    busy,
    "spent_token",
    ["token_hash"],
    `expires_at < $1::timestamptz - interval '${SPENT_TOKEN_MARGIN}'`,
    [now],
  );
  const tokenQuotas = await deleteInBatches(
    sql,
    busy,
    "token_quota",
    ["key_id", "epoch"],
    `epoch ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
      AND epoch COLLATE "C" < to_char($1::timestamptz AT TIME ZONE 'UTC', 'YYYY-MM-DD')`,
    [now],
  );
  const reporters = await deleteInactiveReporters(sql, busy, now);
  return { reporters, tokenQuotas, spentTokens, federationTombstones };
}

/**
 * Deletes the reporters inactive past {@link REPORTER_RETENTION_MONTHS},
 * {@link RETENTION_BATCH} per transaction. Each takes the crowd's lock first,
 * then the reporter rows it can lock without waiting, then deletes them: the
 * order every landing takes them in (the crowd's lock, then the reporter row
 * its evidence references), so the two never deadlock, and a landing holding
 * the lock is never interleaved with the delete. The delete's trigger strips
 * the reporters' keys from what they reported, and its foreign keys take
 * their votes, refusals and quotas.
 */
async function deleteInactiveReporters(
  sql: postgres.Sql,
  busy: () => void,
  now: string,
): Promise<number> {
  return crowdBatches(sql, busy, async (tx) => {
    const keys = (
      await tx<{ key_id: string }[]>`
            SELECT key_id FROM conditions.reporter
             WHERE last_active_at < ${now}::timestamptz
                     - make_interval(months => ${REPORTER_RETENTION_MONTHS})
               AND entitlement_expires_at < ${now}::timestamptz
                     - make_interval(months => ${REPORTER_RETENTION_MONTHS})
             LIMIT ${RETENTION_BATCH} FOR UPDATE SKIP LOCKED`
    ).map((r) => r.key_id);
    if (keys.length === 0) return 0;
    return (await tx`DELETE FROM conditions.reporter WHERE key_id = ANY(${keys})`).count;
  });
}

/**
 * A superseded observation has no latest row. Keep its result and key/nonce
 * through admission (including clock skew), which also covers the minute rate
 * window. A retained row must have ended a full history window ago. Strip its
 * reporter before dropping the ledger used by reporter_strip_key.
 */
async function pruneObservationEvidence(sql: postgres.Sql, opts: SweepOptions, busy: () => void) {
  const cutoff = new Date(
    Date.parse(opts.now) - Math.max(opts.historyDays * 86_400_000, REPORT_ADMISSION_WINDOW_MS),
  );
  await crowdBatches(sql, busy, async (tx) => {
    const stripped = await tx`
      UPDATE conditions.observation_latest
         SET reading = reading #- '{provenance,reporter}'
       WHERE series_id IN (
         SELECT series_id FROM conditions.observation_latest
          WHERE crowd_record_id IS NOT NULL AND expires_at < ${cutoff}
            AND reading #> '{provenance,reporter}' IS NOT NULL
          LIMIT ${RETENTION_BATCH} FOR UPDATE SKIP LOCKED)`;
    const retained = (id: "subject_id" | "record_id") => tx`EXISTS (
      SELECT 1 FROM conditions.observation_latest l
       WHERE l.crowd_record_id = ${tx(id)}
         AND (l.expires_at IS NULL OR l.expires_at >= ${cutoff}
              OR l.reading #> '{provenance,reporter}' IS NOT NULL))`;
    const claims = await tx`
      DELETE FROM conditions.sub_claim WHERE id IN (
        SELECT id FROM conditions.sub_claim
         WHERE subject_class = 'observation' AND created_at < ${cutoff}
           AND NOT ${retained("subject_id")}
         LIMIT ${RETENTION_BATCH} FOR UPDATE SKIP LOCKED)`;
    const evidence = await tx`
      DELETE FROM conditions.report_evidence WHERE id IN (
        SELECT id FROM conditions.report_evidence
         WHERE record_class = 'observation' AND occurred_at < ${cutoff}
           AND NOT ${retained("record_id")}
         LIMIT ${RETENTION_BATCH} FOR UPDATE SKIP LOCKED)`;
    return Math.max(stripped.count, claims.count, evidence.count);
  });
}

/** Serialize each retention batch with landings, rekeys and reporter deletion. */
async function crowdBatches(
  sql: postgres.Sql,
  busy: () => void,
  batch: (tx: postgres.TransactionSql) => Promise<number>,
): Promise<number> {
  return retentionBatches(
    busy,
    // What a batch removes was over, or never shown: it changes nothing a reader sees.
    () => publishSources(sql, [CROWD_SOURCE_ID], ({ tx }) => batch(tx)),
  );
}

async function retentionBatches(busy: () => void, batch: () => Promise<number>): Promise<number> {
  let total = 0;
  for (;;) {
    try {
      const taken = await batch();
      total += taken;
      if (taken < RETENTION_BATCH) return total;
    } catch (err) {
      if (!isLockTimeout(err)) throw err;
      busy();
      return total;
    }
  }
}

/**
 * Deletes the rows of `table` matching `where`, {@link RETENTION_BATCH} per
 * statement, until a batch comes back short. Rows locked by another
 * transaction are skipped rather than waited for. Returns how many it deleted.
 */
async function deleteInBatches(
  sql: postgres.Sql,
  busy: () => void,
  table: string,
  key: readonly string[],
  where: string,
  params: readonly (string | number)[],
): Promise<number> {
  const cols = key.join(", ");
  return retentionBatches(busy, async () => {
    const rows = await sql.unsafe(
      `DELETE FROM conditions.${table} WHERE (${cols}) IN (
         SELECT ${cols} FROM conditions.${table} WHERE ${where}
          LIMIT ${RETENTION_BATCH} FOR UPDATE SKIP LOCKED)`,
      [...params],
    );
    return rows.count;
  });
}

/**
 * Marks the crowd readings whose report's lifetime has passed `expired`,
 * under the crowd's lock, and recomputes the fused rows they fed. A negated
 * report stays negated: that is the stronger statement.
 */
async function expireCrowdObservations(sql: postgres.Sql, opts: SweepOptions): Promise<number> {
  return publishSources(sql, [CROWD_SOURCE_ID], async (publication) => {
    const { tx } = publication;
    const rows = await publication.write(
      CROWD_SOURCE_ID,
      (version) => tx<{ feature_id: string | null; property: string }[]>`
      UPDATE conditions.observation_latest
         SET evidence_state = 'expired', publication_version = ${version},
             selection_version = ${version}
       WHERE source_id = ${CROWD_SOURCE_ID} AND expires_at < ${opts.now}
         AND evidence_state IS DISTINCT FROM 'expired' AND evidence_state IS DISTINCT FROM 'negated'
      RETURNING feature_id, property`,
    );
    await refreshFused(
      tx,
      opts.registry,
      rows.flatMap((r) =>
        r.feature_id === null ? [] : [{ featureId: r.feature_id, properties: [r.property] }],
      ),
      opts,
    );
    return rows.length;
  });
}

/** An on-demand row past its expiry. ($1 = now) */
const ON_DEMAND_EXPIRED = `r.access_mode = 'on_demand' AND r.expires_at < $1`;

/** A series of a transient property past its reading's expiry. ($1 = now, $2 = the properties) */
const TRANSIENT_EXPIRED = `r.property = ANY($2::text[]) AND r.expires_at < $1`;

/**
 * Transient series deleted per transaction: a day of satellite detections
 * is hundreds of thousands of rows, and one source's lock is held only for
 * a batch at a time, so a poll of that source waits for no more than that.
 */
const TRANSIENT_BATCH = 5000;

/** A record tombstoned longer ago than the history window. ($1 = now, $2 = history days) */
const PURGEABLE = `r.tombstoned_at < $1::timestamptz - make_interval(days => $2)`;

/**
 * Runs `act` on the rows of `table` matching `where`, one publication per
 * source, on the rows that still match once the lock
 * is held — so a poll writing in between is never undone. With `batch`, a
 * source's rows are taken at most that many per transaction, until none is
 * left. A source whose lock is held past `lock_timeout` (a long publication)
 * is left to the next sweep and counted by `busy`. Returns how many rows it
 * acted on.
 */
async function perSource(
  sql: postgres.Sql,
  busy: () => void,
  { table, key }: { table: string; key: string },
  where: string,
  params: readonly (string | number | readonly string[])[],
  act: (publication: SourcePublication, ids: string[], sourceId: string) => Promise<unknown>,
  batch?: number,
): Promise<number> {
  // Both tombstone states qualify. Naming the two partial index predicates lets
  // PostgreSQL combine their bitmaps or scan once on mass expiry. The explicit
  // non-null check lets generic plans account for rows without an expiry.
  const discoveryWhere =
    where === ON_DEMAND_EXPIRED && (table === "feature" || table === "offer")
      ? `${where} AND r.expires_at IS NOT NULL
         AND (r.tombstoned_at IS NULL OR r.tombstoned_at IS NOT NULL)`
      : where;
  const sources = await sql.unsafe<{ source_id: string }[]>(
    `SELECT DISTINCT r.source_id FROM conditions.${table} r WHERE ${discoveryWhere}`,
    [...params],
  );
  const limit = batch === undefined ? "" : `LIMIT ${batch}`;
  let n = 0;
  for (const { source_id } of sources) {
    let taken: number;
    do {
      try {
        taken = (await sql.begin(async (tx) => {
          const publication = await openSourcePublication(tx, [source_id]);
          const rows = await tx.unsafe<{ id: string }[]>(
            `SELECT r.${key} AS id FROM conditions.${table} r
              WHERE ${where} AND r.source_id = $${params.length + 1} ${limit}`,
            [...params, source_id],
          );
          if (rows.length === 0) return 0;
          await act(
            publication,
            rows.map((r) => String(r.id)),
            source_id,
          );
          return rows.length;
        })) as number;
      } catch (err) {
        if (!isLockTimeout(err)) throw err;
        busy();
        break;
      }
      n += taken;
    } while (batch !== undefined && taken === batch);
  }
  return n;
}
