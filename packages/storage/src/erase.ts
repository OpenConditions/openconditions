import {
  type Erasures,
  liftErasure,
  REVISIONED_CLASSES,
  type RevisionedClass,
  recordErasure,
  standingErasures,
  statementDigest,
  withoutRelations,
} from "@openconditions/core/server";
import {
  computeChangeKinds,
  historyEligible,
  parseRecordId,
  type Registry,
  sha256Hex,
} from "@openconditions/model";
import type postgres from "postgres";
import { endDirectWork } from "./attempt-authority.js";
import { insertRows, writeBatches } from "./bulk.js";
import { removeReportsOf, updateCanonicalView } from "./canonical-view.js";
import { type RemovalTx, removeDerived, stopDerivations } from "./derivations.js";
import {
  conditionsOf,
  HELD_ERASED,
  NAMING_PLACES,
  type NamingPart,
  namespacesOf,
  namingValues,
  relatesTo,
} from "./erasure-places.js";
import {
  advanceInstanceRevision,
  type InstanceRevision,
  lockInstanceRevision,
} from "./instance-state.js";
import { deleteSeriesHistory } from "./observation-partitions.js";
import { CROWD_SOURCE_ID, openSourcePublication, type SourcePublication } from "./publication.js";
import { removeRows, restateRecords } from "./published-rows.js";
import { ERASURE_REASON, type RecordChange } from "./record-events.js";
import { requestRawPurges } from "./source-policy.js";
import { loadRecords, REVISION_COLUMNS, revisionRow, tombstoneRecords } from "./write-records.js";

type Tx = postgres.TransactionSql;
type Rec = Record<string, unknown>;

export interface EraseContext {
  registry: Registry;
  instanceId: string;
  /** The transaction time. */
  now: string;
}

/**
 * What an erasure did: `erased` what was held, found it `already erased`, or
 * held nothing of it and keeps it out from now on.
 */
export type ErasureOutcome = "erased" | "already erased" | "kept out";

/** What this instance holds of records that are to be erased, and of everything about them. */
interface Holding {
  /** Their ids, and those of the records that go with them. */
  erased: string[];
  /** Records to end as erased, by class and source: the records, offers on them, what was made from them. */
  records: Held[];
  /** Whatever has an event of such a record: the journal can outlive it and its ordinary tombstone. */
  history: Held[];
  /** Readings about them. */
  series: Held[];
  /** Records, ended ones too, that only refer to them, which stay without the reference. */
  referring: Held[];
  /** Whether anything was worked out or noted of them, or a report gives their name. */
  traced: boolean;
}
interface Held {
  class: RevisionedClass;
  id: string;
  source_id: string;
}

const HOLDING = `SELECT DISTINCT part, class, id, source_id FROM (
  ${NAMING_PLACES.filter(({ part }) => part !== "former" && part !== "past")
    .map((place) => {
      const { part, table, row } = place;
      const rows = `FROM conditions.${table} r WHERE ${conditionsOf(place)}`;
      return row === undefined
        ? `SELECT '${part}', '', '', '' WHERE EXISTS (SELECT 1 ${rows})`
        : `SELECT '${part}', ${row.class}, ${row.id}, ${row.source} ${rows}`;
    })
    .join("\n  UNION ALL ")}) held(part, class, id, source_id)
  ORDER BY part, class, id`;

/** The holding of the records `ids`, whatever became of them since, and of what goes with them. */
async function holdingOf(tx: Tx, ids: readonly string[]): Promise<Holding> {
  let erased = [...new Set(ids)];
  for (;;) {
    const rows = await tx.unsafe<(Held & { part: NamingPart })[]>(HOLDING, namingValues(erased));
    const of = (part: NamingPart): Held[] =>
      rows
        .filter((row) => row.part === part)
        .map(({ class: cls, id, source_id }) => ({ class: cls, id, source_id }));
    const records = of("records");
    const all = new Set([...erased, ...records.map(({ id }) => id)]);
    // What goes with a record can itself be referred to, or have something made from it.
    if (all.size > erased.length) {
      erased = [...all];
      continue;
    }
    return {
      erased,
      records,
      history: of("history"),
      series: of("series"),
      referring: of("referring").filter(({ id }) => !all.has(id)),
      traced: rows.some(({ part }) => part === "traces" || part === "mentions"),
    };
  }
}

const isEmpty = ({ records, history, series, referring, traced }: Holding) =>
  !traced && records.length + history.length + series.length + referring.length === 0;

const sourcesOf = ({ records, history, series, referring }: Holding) =>
  [...records, ...history, ...series, ...referring].map((row) => row.source_id);

function bySource<T extends { source_id: string }>(rows: readonly T[]): [string, T[]][] {
  const grouped = new Map<string, T[]>();
  for (const row of rows) grouped.set(row.source_id, [...(grouped.get(row.source_id) ?? []), row]);
  return [...grouped];
}

/** Peer landings share this lock. Removals wait for the landing and prevent a later write. */
const PEER_ERASURE = "peer_erasure";
export const lockPeerErasures = (tx: Tx) =>
  tx`SELECT pg_advisory_xact_lock(hashtextextended(${PEER_ERASURE}, 0))`;
export const sharePeerErasures = (tx: Tx) =>
  tx`SELECT pg_advisory_xact_lock_shared(hashtextextended(${PEER_ERASURE}, 0))`;

/**
 * Has what peers sent of the records `ids` gone from every read with this
 * commit, and every relation to them, and has the stored copies of `origins`
 * follow in batches (`conditions.peer_erasure`). The queue holds no record id
 * and belongs to no grant.
 */
export async function suppressReceived(
  tx: Tx,
  origins: readonly string[],
  ids: readonly string[],
): Promise<void> {
  const revision = await advanceInstanceRevision(tx, { restricts: true });
  if (ids.length === 0) return;
  await tx`
    INSERT INTO conditions.peer_erasure (origin, revision, digests)
    SELECT origin, ${revision}, ${ids.map(sha256Hex)}::text[]
      FROM unnest(${origins as string[]}::text[]) AS origin`;
}

/** The peers that sent one of the records, a reading or an offer of it, or an event of it. */
async function suppliersOf(tx: Tx, ids: readonly string[]): Promise<string[]> {
  const wanted = ids as string[];
  const named = tx`(SELECT split_part(x, ':', 2), x FROM unnest(${wanted}::text[]) x)`;
  const rows = await tx<{ origin: string }[]>`
    SELECT origin FROM conditions.peer_record
     WHERE (class, record_id) IN ${named} OR subject_id = ANY(${wanted}::text[])
    UNION SELECT origin FROM conditions.peer_series
           WHERE feature_id = ANY(${wanted}::text[])
              OR subject_key = ANY(${wanted.map((id) => `situation:${id}`)}::text[])
    UNION SELECT g.origin FROM conditions.peer_event e JOIN conditions.peer_grant g ON g.ref = e.grant_ref
           WHERE (e.class, e.record_id) IN ${named}
    ORDER BY origin`;
  return rows.map((row) => row.origin);
}

/** What the record `id` says, by its digest; null where it is not held, or is not told by that. */
async function statementOf(tx: Tx, id: string): Promise<string | null> {
  // A cancellation can leave only an event, or a stripped current row.
  // Read the last placed report before the disposal deletes its history.
  const [row] = await tx<{ record: Rec }[]>`
    SELECT record FROM (
      SELECT record, 1 AS priority, recorded_at AS at, revision, 0 AS ordinal
        FROM conditions.situation WHERE id = ${id} AND tombstoned_at IS NULL
      UNION ALL
      SELECT r.record, 2, r.received_at, 0, 0 FROM conditions.peer_record r
       WHERE r.class = 'situation' AND r.record_id = ${id}
         AND NOT EXISTS (SELECT FROM conditions.peer_erasure w WHERE w.origin = r.origin
           AND conditions.peer_record_erased(w.digests, r.record_id, r.record))
      UNION ALL
      SELECT snapshot, 3, created_at, version, ordinal FROM conditions.federation_outbox
       WHERE record_class = 'situation' AND record_id = ${id} AND snapshot IS NOT NULL
      UNION ALL
      SELECT e.record, 3, e.journalled_at, e.version, e.ordinal FROM conditions.peer_event e
        JOIN conditions.peer_grant g ON g.ref=e.grant_ref
       WHERE e.class = 'situation' AND e.record_id = ${id} AND e.record IS NOT NULL
         AND NOT EXISTS (SELECT FROM conditions.peer_erasure w WHERE w.origin = g.origin
           AND conditions.peer_event_gone(w.digests, g.origin, e.record_id, e.record))
      UNION ALL
      SELECT record, 4, recorded_at, revision, 0 FROM conditions.situation
       WHERE id = ${id} AND tombstoned_at IS NOT NULL
    ) reports
    WHERE record #>> '{location,geometry}' IS NOT NULL
    ORDER BY priority, at DESC, revision DESC, ordinal DESC LIMIT 1`;
  return (row && statementDigest(row.record)) ?? null;
}

/** Runs a statement on the rows of each place of one part that name an erased record; says on how many. */
async function onNaming(
  tx: Tx,
  wanted: NamingPart,
  erased: readonly string[],
  statement: (table: string) => string,
): Promise<number> {
  // Names every parameter, whichever of them a place goes by.
  const given = "WITH given AS (SELECT $1::text[], $2::text[], $3::text[])";
  let rows = 0;
  for (const place of NAMING_PLACES) {
    if (place.part !== wanted) continue;
    const text = `${given} ${statement(`conditions.${place.table} r`)} WHERE ${conditionsOf(place)}`;
    rows += (await tx.unsafe(text, namingValues(erased))).count;
  }
  return rows;
}
const deletion = (table: string) => `DELETE FROM ${table}`;

const namedIn = (ids: readonly string[]) => {
  const gone = new Set<unknown>(ids);
  return (id: unknown) => gone.has(id);
};

/**
 * Takes the relations to erased records out of those that have them: a live one
 * gets a new revision, one that ended stays as it ended. Their sources may go on
 * stating the relation: it is left out of what they state as well
 * ({@link Erasures.withoutRelations}).
 */
async function dropReferences(
  publication: SourcePublication,
  sourceId: string,
  rows: readonly Held[],
  ids: readonly string[],
  ctx: EraseContext,
): Promise<void> {
  const { tx } = publication;
  for (const cls of REVISIONED_CLASSES) {
    const of = rows.filter((row) => row.class === cls).map((row) => row.id);
    const stored = await loadRecords(tx, sourceId, cls, of);
    if (stored.size === 0) continue;
    const ended = (record: Rec) => record["tombstone"] !== undefined;
    const restated = [...stored.values()].map((before): RecordChange => {
      const after = withoutRelations(before, namedIn(ids));
      const renewed = { revision: (after["revision"] as number) + 1, recordedAt: ctx.now };
      return { before, after: ended(before) ? after : { ...after, ...renewed } };
    });
    const records = restated.map(({ after: { evidence: _evidence, ...record } }) => record);
    await restateRecords(
      publication,
      sourceId,
      cls,
      records.map((record) => ({
        id: record["id"],
        record,
        revision: record["revision"],
        recorded_at: record["recordedAt"],
        content_hash: record["contentHash"],
      })),
    );
    const changes = restated.filter(({ before }) => !ended(before as Rec));
    await publication.journal(sourceId, cls, changes);
    await insertRows(
      tx,
      `${cls}_revision`,
      REVISION_COLUMNS(cls),
      changes.flatMap(({ before, after }) =>
        historyEligible(after as never)
          ? [revisionRow(cls, after, computeChangeKinds(ctx.registry, before as Rec, after))]
          : [],
      ),
    );
  }
}

/**
 * Takes the relations to the erased `ids` out of every earlier revision and
 * event of `sources`, and says whether there were any, and whether an event had
 * `told` of one. An event is not deleted for it: what it says of its own record,
 * its end among it, is told nowhere else.
 */
async function dropPastReferences(
  publication: SourcePublication,
  sources: readonly string[],
  ids: readonly string[],
): Promise<"none" | "kept" | "told"> {
  const { tx } = publication;
  let found: "none" | "kept" | "told" = "none";
  for (const { table, id, n, source } of [
    ...REVISIONED_CLASSES.map((cls) => ({
      table: `${cls}_revision`,
      id: `${cls}_id`,
      n: "revision",
      source: `(SELECT r.source_id FROM conditions.${cls} r WHERE r.id = t.${cls}_id)`,
    })),
    { table: "federation_outbox", id: "record_id", n: "seq", source: "t.source_id" },
  ]) {
    const past = await tx.unsafe<{ id: string; n: string; snapshot: Rec }[]>(
      `SELECT t.${id} AS id, t.${n}::text AS n, t.snapshot FROM conditions.${table} t
        WHERE ${relatesTo("t.snapshot", "$1")} AND ${source} = ANY($2::text[])`,
      [ids as string[], sources as string[]],
    );
    if (past.length > 0) found = table === "federation_outbox" ? "told" : "kept";
    const without = past.map((row) => ({
      ...row,
      snapshot: withoutRelations(row.snapshot, namedIn(ids)),
    }));
    for (const batch of writeBatches(without)) {
      await tx.unsafe(
        `UPDATE conditions.${table} t SET snapshot = r.snapshot
           FROM jsonb_to_recordset($1::text::jsonb) AS r(id text, n bigint, snapshot jsonb)
          WHERE t.${id} = r.id AND t.${n} = r.n`,
        [JSON.stringify(batch)],
      );
    }
  }
  return found;
}

/** The ids of `rows` that have a row of their own. */
async function havingRow(tx: Tx, rows: readonly Held[]): Promise<Set<string>> {
  if (rows.length === 0) return new Set();
  const held = await tx.unsafe<{ id: string }[]>(
    REVISIONED_CLASSES.map(
      (cls) => `SELECT id FROM conditions.${cls} WHERE id = ANY($1::text[])`,
    ).join(" UNION ALL "),
    [rows.map(({ id }) => id)],
  );
  return new Set(held.map(({ id }) => id));
}

/**
 * Ends and removes all of a holding, in the publication of its sources. `told`
 * says whether an event of another record referred to any of it.
 */
async function removeHolding(
  publication: SourcePublication,
  tx: RemovalTx,
  holding: Holding,
  told: boolean,
  ctx: EraseContext,
): Promise<void> {
  const { erased, records, history, series: readings, referring } = holding;
  const going = new Set(erased);
  // A tariff that applies elsewhere since is another site's now: only what was said of it then goes.
  const moved = await havingRow(
    tx,
    history.filter(({ id }) => !going.has(id)),
  );
  // What is about an erased record is erased by places of its own. Only what stays can still name it.
  publication.referred = told || referring.length > 0 || moved.size > 0;
  for (const [sourceId, rows] of bySource(readings)) {
    const series = rows.map((row) => row.id);
    await publication.erasePositions(sourceId, "observation", series.map(Number));
    await removeDerived(tx, series, { readings: true });
    await removeReportsOf(tx, series);
    await deleteSeriesHistory(tx, series);
    await removeRows(publication, sourceId, "observation_latest", series, { ended: false });
  }
  const current = new Set(records.map((row) => row.id));
  const outlived = history.filter(({ id }) => !current.has(id) && !moved.has(id));
  for (const [sourceId, rows] of bySource(outlived)) {
    for (const cls of REVISIONED_CLASSES) {
      await publication.eraseRecords(
        sourceId,
        cls,
        rows.filter((row) => row.class === cls).map((row) => row.id),
      );
    }
  }
  for (const [sourceId, rows] of bySource(records)) {
    for (const cls of REVISIONED_CLASSES) {
      const of = rows.filter((row) => row.class === cls).map((row) => row.id);
      await tombstoneRecords(publication, sourceId, cls, of, ERASURE_REASON, ctx);
      // Its cluster and the fused readings it fed are made anew without it.
      if (cls === "feature" && of.length > 0) {
        await updateCanonicalView(
          publication,
          ctx.registry,
          { sourceId, featureIds: of, observations: [] },
          ctx,
        );
      }
    }
  }
  await onNaming(tx, "history", erased, deletion);
  await onNaming(tx, "traces", erased, deletion);
  // A report keeps the witness it gained, and a match without a name stands no longer.
  await onNaming(
    tx,
    "mentions",
    erased,
    (table) => `UPDATE ${table} SET details = details - ARRAY['merged', 'matchedRecord']`,
  );
  for (const [sourceId, rows] of bySource(referring)) {
    await dropReferences(publication, sourceId, rows, erased, ctx);
  }
}

/** Another source was found to hold something of the record once the locks were held. */
class MoreSources extends Error {}

/** What begins a transaction: a pool, or whoever has to know for certain what became of it. */
export interface Transactions {
  begin<T>(work: (tx: Tx) => Promise<T>): Promise<unknown>;
}

/** Runs `work` in the publication of whatever source holds something of `ids`, or is named by one. */
async function publishingAll<T>(
  sql: Transactions,
  ids: readonly string[],
  work: (publication: SourcePublication, holding: Holding, before: InstanceRevision) => Promise<T>,
): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return (await sql.begin(async (tx) => {
        const before = await lockInstanceRevision(tx);
        const named = new Set([
          ...namespacesOf(ids),
          CROWD_SOURCE_ID,
          ...sourcesOf(await holdingOf(tx, ids)),
        ]);
        const publication = await openSourcePublication(tx, [...named]);
        // A source may have stored or ended something of it while its lock was waited for.
        const holding = await holdingOf(tx, ids);
        if (sourcesOf(holding).some((id) => !named.has(id))) throw new MoreSources();
        return work(publication, holding, before);
      })) as T;
    } catch (err) {
      if (!(err instanceof MoreSources) || attempt === 5) throw err;
    }
  }
}

/** What an erasure of several records found of them. */
export interface ErasedRecords {
  /** Anything of them, or about them, was held here. */
  held: boolean;
  /** Each of them was erased already. */
  stood: boolean;
  /** The peers that supplied any of them. */
  from: string[];
}

/**
 * The operator's erasure of records (a GDPR request, a takedown), a standing
 * decision rather than an event: from this transaction on nothing of them is
 * stored, whatever brings it ({@link Erasures}), until {@link liftRecord}. What
 * is held of them goes at once: each is tombstoned `rights_revoked` without
 * its content, its history and earlier events, and an event of its end is left
 * for whoever was given it. So do the readings and offers about it with their
 * history and the reports made of them, what was derived from it, and the
 * references to it. Speeds and profiles its readings went into go with them, and
 * are made anew without it. Received copies are hidden by the same commit, and
 * deleted after it, a batch at a time.
 *
 * Files are ingest's to write: the archive's listing is withdrawn here, and the
 * instance's revision moves on, which keeps an archive being built from being
 * installed and has every process free its volume at once.
 *
 * It is the one way a record is erased: on its operator's word, again after a
 * restore, and where something of it was found later ({@link enforceErasures}).
 * Erased already and with nothing held, nothing changes. `record` is run last in
 * the same transaction either way, with the revision it began from.
 */
export async function eraseRecords(
  sql: Transactions,
  ids: readonly string[],
  ctx: EraseContext,
  record?: (tx: Tx, before: InstanceRevision) => Promise<void>,
): Promise<ErasedRecords> {
  return publishingAll(sql, ids, async (publication, holding, before) => {
    const { tx } = publication;
    await lockPeerErasures(tx);
    const standing = await standingErasures(tx);
    const stood = ids.every((id) => standing.names(id));
    const from = await suppliersOf(tx, ids);
    for (const id of ids) {
      // One that was erased while it was not held is told by what it says from now on as well.
      const statement = await statementOf(tx, id);
      if (!standing.names(id) || statement !== null) {
        await recordErasure(tx, id, ctx.now, "", statement);
      }
    }
    const { erased, referring } = holding;
    const relating = [...namespacesOf(erased), ...referring.map((row) => row.source_id)];
    // Match retention's lock order before changing the events of any source.
    await tx`
      SELECT 1 FROM conditions.source_publication
       WHERE source_id = ANY(${[...new Set([...relating, ...sourcesOf(holding)])]}::text[])
       ORDER BY source_id FOR NO KEY UPDATE`;
    const former = await onNaming(tx, "former", erased, deletion);
    const past = await dropPastReferences(publication, [...new Set(relating)], erased);
    const held = from.length > 0 || former > 0 || past !== "none" || !isEmpty(holding);
    if (held || !stood) {
      await removeHolding(publication, await stopDerivations(tx), holding, past === "told", ctx);
      const sources = namespacesOf(ids);
      // No poll admitted before the decision can replace the documents being cleared.
      await endDirectWork(tx, sources);
      await requestRawPurges(tx, sources);
      await tx`DELETE FROM conditions.archive_file`;
      // Whoever sends anything may also send what refers to the record.
      const peers = await tx<
        { origin: string }[]
      >`SELECT DISTINCT origin FROM conditions.peer_grant`;
      await suppressReceived(
        tx,
        peers.map((peer) => peer.origin),
        ids,
      );
    }
    await record?.(tx, before);
    return { held, stood, from };
  });
}

/** {@link eraseRecords} of one, and what it came to. */
export async function eraseRecord(
  sql: postgres.Sql,
  ref: { class: RevisionedClass; id: string },
  ctx: EraseContext,
): Promise<ErasureOutcome> {
  return (await eraseRecordWithOrigins(sql, ref, ctx)).outcome;
}

/** {@link eraseRecord}, and which peers supplied the record. */
export async function eraseRecordWithOrigins(
  sql: postgres.Sql,
  ref: { class: RevisionedClass; id: string },
  ctx: EraseContext,
): Promise<{ outcome: ErasureOutcome; from: string[] }> {
  if (parseRecordId(ref.id)?.class !== ref.class) {
    throw new TypeError("record id and class disagree");
  }
  const { held, stood, from } = await eraseRecords(sql, [ref.id], ctx);
  return { outcome: held ? "erased" : stood ? "already erased" : "kept out", from };
}

/**
 * Ends the erasure of a record on the operator's word; says whether there was
 * one. What its publisher still states comes back with its next poll, or once
 * its source is read again from the peer that publishes it; what was held of it
 * before is gone.
 */
export async function liftRecord(sql: postgres.Sql, id: string): Promise<boolean> {
  return sql.begin(async (tx) => {
    await lockInstanceRevision(tx);
    const namespace = parseRecordId(id)?.namespace;
    if (!namespace || !(await standingErasures(tx)).names(id)) return false;
    // A restore can supply a standing decision before any worker has seen
    // it. Establish its cutoff while it is still visible. A normal lift
    // leaves newer working documents intact.
    await endDirectWork(tx, [namespace]);
    const [queued] = await tx`
      SELECT 1 FROM conditions.raw_purge
       WHERE source_id = ${namespace} AND role = 'primary' AND active AND include_cache`;
    if (!queued) await requestRawPurges(tx, [namespace]);
    await liftErasure(tx, id);
    await requestRawPurges(tx);
    await advanceInstanceRevision(tx);
    return true;
  }) as Promise<boolean>;
}

/** Records erased in one transaction by {@link enforceErasures}. */
const ENFORCED_AT_ONCE = 100;

/**
 * Erases once more whatever is held of records erased here that was not when
 * they were erased: out of a restored backup, or stored by a source that took no
 * part in the erasure's transaction. A restored instance does not go on before
 * it ran, every process's start runs it, and so does every erasure. Returns how
 * many records it found.
 */
export async function enforceErasures(
  sql: postgres.Sql,
  ctx: Omit<EraseContext, "now"> & { now: () => string },
): Promise<number> {
  const sources = await sql<{ namespace: string }[]>`
    SELECT DISTINCT namespace FROM conditions.federation_tombstone WHERE peer_instance_id = ''`;
  if (sources.length === 0) return 0;
  const found = await sql.unsafe<{ id: string }[]>(HELD_ERASED, [
    sources.map(({ namespace }) => namespace),
  ]);
  const ids = found.map(({ id }) => id);
  for (let at = 0; at < ids.length; at += ENFORCED_AT_ONCE) {
    const some = ids.slice(at, at + ENFORCED_AT_ONCE);
    await eraseRecords(sql, some, { ...ctx, now: ctx.now() });
  }
  return ids.length;
}
