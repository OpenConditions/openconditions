import {
  type Erasures,
  liftErasure,
  REVISIONED_CLASSES,
  type RevisionedClass,
  recordErasure,
  standingErasures,
  statementDigest,
} from "@openconditions/core/server";
import {
  computeChangeKinds,
  contentHash,
  FUSED_SOURCE_IDS,
  historyEligible,
  parseRecordId,
  type Registry,
} from "@openconditions/model";
import type postgres from "postgres";
import { endDirectWork } from "./attempt-authority.js";
import { insertRows, writeBatches } from "./bulk.js";
import { updateCanonicalView } from "./canonical-view.js";
import { type RemovalTx, removeDerived, stopDerivations } from "./derivations.js";
import { advanceInstanceRevision, lockInstanceRevision } from "./instance-state.js";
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

/** What this instance holds of one record: itself, and everything that is about it. */
interface Holding {
  /** Records to end as erased, by class and source: the record, offers on it, what was derived from it. */
  records: { class: RevisionedClass; id: string; source_id: string }[];
  /** The journal can outlive a record and its ordinary tombstone. */
  history: Holding["records"];
  /** Readings about it. */
  series: { id: string; source_id: string }[];
  /** Records, ended ones too, that only refer to it, which stay without the reference. */
  referring: { class: RevisionedClass; id: string; source_id: string }[];
}

/** The holding of the records `ids`, whatever became of them since. */
async function holdingOf(tx: Tx, ids: readonly string[]): Promise<Holding> {
  const wanted = ids as string[];
  const refs = wanted.map((id) => ({ provenance: { derivedFrom: { records: [{ id }] } } }));
  const sources = namespacesOf(wanted);
  const records = await tx<Holding["records"]>`
    SELECT class, id, source_id FROM (
      SELECT 'situation' AS class, id, source_id, tombstone_reason FROM conditions.situation
       WHERE id = ANY(${wanted}::text[])
      UNION ALL
      SELECT 'feature', id, source_id, tombstone_reason FROM conditions.feature
       WHERE id = ANY(${wanted}::text[])
      UNION ALL
      SELECT 'offer', id, source_id, tombstone_reason FROM conditions.offer
       WHERE id = ANY(${wanted}::text[]) OR subject_id = ANY(${wanted}::text[])
      UNION ALL
      SELECT 'situation', s.id, s.source_id, s.tombstone_reason FROM conditions.situation s
       WHERE s.source_id = ANY(${sources}::text[]) AND s.origin = 'derived'
         AND s.record @> ANY(ARRAY(SELECT jsonb_array_elements(${tx.json(refs as never)}))::jsonb[])) held
     WHERE tombstone_reason IS DISTINCT FROM ${ERASURE_REASON}
     ORDER BY 1, 2`;
  const history = await tx<Holding["history"]>`
    SELECT DISTINCT record_class AS class, record_id AS id, source_id
      FROM conditions.federation_outbox
     WHERE (record_class = ANY(${[...REVISIONED_CLASSES]}::text[]) AND record_id = ANY(${wanted}::text[]))
        OR (record_class='offer' AND
            COALESCE(snapshot #>> '{subject,featureId}', snapshot #>> '{subject,situationId}') = ANY(${wanted}::text[]))
        OR (snapshot #> '{provenance,derivedFrom,records}' IS NOT NULL AND
            snapshot #> '{provenance,derivedFrom,records}' @> ANY(ARRAY(
              SELECT jsonb_build_array(jsonb_build_object('id', x)) FROM unnest(${wanted}::text[]) x)))`;
  const series = await tx<Holding["series"]>`
    SELECT series_id::text AS id, source_id FROM conditions.observation_latest
     WHERE feature_id = ANY(${wanted}::text[]) AND source_id <> ALL(${[...FUSED_SOURCE_IDS]}::text[])
     ORDER BY series_id`;
  // The relations of a record that ended are in no table, and a source relates its own records.
  const referring = await tx.unsafe<Holding["referring"]>(
    `${REVISIONED_CLASSES.map(
      (cls) => `
      SELECT '${cls}' AS class, id, source_id FROM conditions.${cls}
       WHERE id IN (SELECT from_id FROM conditions.record_relation
                     WHERE from_class = '${cls}' AND to_id = ANY($1::text[]))
         AND id <> ALL($1::text[])
      UNION
      SELECT '${cls}', id, source_id FROM conditions.${cls}
       WHERE source_id = ANY($2::text[]) AND tombstoned_at IS NOT NULL
         AND ${relatesTo("record", "$1")}`,
    ).join(" UNION ALL ")} ORDER BY 1, 2`,
    [wanted, sources],
  );
  return { records, history, series, referring };
}

const namespacesOf = (ids: readonly string[]) => [
  ...new Set(ids.map((id) => parseRecordId(id)?.namespace ?? "")),
];

/** The SQL condition under which the record in `json` refers to one of the ids in the parameter `ids`. */
const relatesTo = (json: string, ids: string) =>
  `${json} -> 'relations' @> ANY(ARRAY(
     SELECT jsonb_build_array(jsonb_build_object('ref', jsonb_build_object('id', x)))
       FROM unnest(${ids}::text[]) x))`;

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

/** Signed records cannot be redacted in place. Drop the affected bodies and
 * their memberships, wherever the operator saw them or just at the peer that
 * erased them. Observations own a reading by cascade. */
export async function removeReceived(
  tx: Tx,
  ids: readonly string[],
  peer: string | null = null,
): Promise<{ origins: string[]; count: number }> {
  if (ids.length === 0) return { origins: [], count: 0 };
  const mentions = (body: string) => `(
    ${body} #>> '{subject,featureId}' = ANY($1::text[])
    OR ${body} #>> '{subject,situationId}' = ANY($1::text[])
    OR ${body} #>> '{subject,id}' = ANY($1::text[])
    OR ${body} #> '{provenance,derivedFrom,records}' @> ANY(ARRAY(
       SELECT jsonb_build_array(jsonb_build_object('id', x)) FROM unnest($1::text[]) x))
    OR ${relatesTo(body, "$1")})`;
  const rows = await tx.unsafe<{ origin: string; n: number }[]>(
    `
    WITH records AS (
      DELETE FROM conditions.peer_record WHERE ($2::text IS NULL OR origin = $2)
        AND (record_id = ANY($1::text[]) OR ${mentions("record")})
      RETURNING origin, class, ref, record_id
    ), series AS (
      DELETE FROM conditions.peer_series s USING conditions.peer_reading d
       WHERE d.series = s.ref AND ($2::text IS NULL OR s.origin = $2)
         AND (s.feature_id = ANY($1::text[]) OR ${mentions("s.template")} OR ${mentions("d.reading")}
           OR ('oc:observation:' || (s.template ->> 'namespace') || ':' || (d.reading ->> 'id')) = ANY($1::text[]))
      RETURNING s.origin, s.ref
    ), members AS (
      DELETE FROM conditions.peer_member m USING (
        SELECT class, ref FROM records UNION ALL SELECT 'observation', ref FROM series
      ) gone WHERE m.class = gone.class AND m.item = gone.ref
    ), events AS (
      DELETE FROM conditions.peer_event e USING conditions.peer_grant g
      WHERE g.ref = e.grant_ref AND ($2::text IS NULL OR g.origin = $2)
        AND (e.record_id = ANY($1::text[]) OR ${mentions("e.record")}
          OR (g.origin,e.record_id) IN (SELECT origin,record_id FROM records))
      RETURNING g.origin
    )
    SELECT origin,count(*)::int AS n FROM (
      SELECT origin FROM records UNION ALL SELECT origin FROM series UNION ALL SELECT origin FROM events
    ) gone GROUP BY origin ORDER BY origin`,
    [ids as string[], peer],
  );
  return { origins: rows.map((row) => row.origin), count: rows.reduce((n, row) => n + row.n, 0) };
}

/** What the record `id` says, by its digest; null where it is not held, or is not told by that. */
async function statementOf(tx: Tx, id: string): Promise<string | null> {
  // A cancellation can leave only an event, or a stripped current row.
  // Read the last placed report before removeReceived deletes its history.
  const [row] = await tx<{ record: Rec }[]>`
    SELECT record FROM (
      SELECT record, 1 AS priority, recorded_at AS at, revision, 0 AS ordinal
        FROM conditions.situation WHERE id = ${id} AND tombstoned_at IS NULL
      UNION ALL
      SELECT r.record, 2, r.received_at, 0, 0 FROM conditions.peer_record r
       WHERE r.class = 'situation' AND r.record_id = ${id}
         AND NOT EXISTS (SELECT FROM conditions.peer_erasure w WHERE w.origin = r.origin
           AND conditions.peer_names_erased(w.digests, r.record_id, r.record))
      UNION ALL
      SELECT snapshot, 3, created_at, version, ordinal FROM conditions.federation_outbox
       WHERE record_class = 'situation' AND record_id = ${id} AND snapshot IS NOT NULL
      UNION ALL
      SELECT e.record, 3, e.journalled_at, e.version, e.ordinal FROM conditions.peer_event e
        JOIN conditions.peer_grant g ON g.ref=e.grant_ref
       WHERE e.class = 'situation' AND e.record_id = ${id} AND e.record IS NOT NULL
         AND NOT EXISTS (SELECT FROM conditions.peer_erasure w WHERE w.origin = g.origin
           AND conditions.peer_event_erased(w.digests, g.origin, e.record_id, e.record))
      UNION ALL
      SELECT record, 4, recorded_at, revision, 0 FROM conditions.situation
       WHERE id = ${id} AND tombstoned_at IS NOT NULL
    ) reports
    WHERE record #>> '{location,geometry}' IS NOT NULL
    ORDER BY priority, at DESC, revision DESC, ordinal DESC LIMIT 1`;
  return (row && statementDigest(row.record)) ?? null;
}

/** Everything of the records `ids` that no source publishes and nothing else removes with them. */
async function removeTraces(tx: RemovalTx, ids: readonly string[]): Promise<void> {
  const gone = ids as string[];
  const sites = gone.map((id) => `feature:${id}`);
  for (const table of ["record_segment", "record_binding", "binding_queue", "report_evidence"]) {
    await tx.unsafe(`DELETE FROM conditions.${table} WHERE record_id = ANY($1::text[])`, [gone]);
  }
  await tx`DELETE FROM conditions.sub_claim WHERE subject_id = ANY(${gone}::text[])`;
  await tx`
    DELETE FROM conditions.feature_link WHERE a_id = ANY(${gone}::text[]) OR b_id = ANY(${gone}::text[])`;
  await tx`DELETE FROM conditions.observation_revision WHERE feature_id = ANY(${gone}::text[])`;
  await tx`DELETE FROM conditions.travel_time_binding WHERE feature_id = ANY(${gone}::text[])`;
  for (const table of ["sensor_segment", "sensor_match_failure", "sensor_baseline"]) {
    await tx.unsafe(`DELETE FROM conditions.${table} WHERE subject_key = ANY($1::text[])`, [sites]);
  }
}

/** The record as it is without its relations to erased ones, under a hash of its own. */
function unnamed(erasures: Erasures, record: Rec): Rec {
  const rest = erasures.withoutRelations(record);
  return rest === record || rest["contentHash"] === undefined
    ? rest
    : { ...rest, contentHash: contentHash(rest) };
}

/**
 * Takes the relations to erased records out of those that have them: a live one
 * gets a new revision, one that ended stays as it ended. Their sources may go on
 * stating the relation: it is left out of what they state as well
 * ({@link Erasures.withoutRelations}).
 */
async function dropReferences(
  publication: SourcePublication,
  sourceId: string,
  rows: Holding["referring"],
  ids: readonly string[],
  ctx: EraseContext,
): Promise<void> {
  const { tx } = publication;
  const erasures = await publication.erasures();
  for (const cls of REVISIONED_CLASSES) {
    const of = rows.filter((row) => row.class === cls).map((row) => row.id);
    const stored = await loadRecords(tx, sourceId, cls, of);
    if (stored.size === 0) continue;
    const ended = (record: Rec) => record["tombstone"] !== undefined;
    const restated = [...stored.values()].map((before): RecordChange => {
      const after = unnamed(erasures, before);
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
  await tx`
    DELETE FROM conditions.record_relation
     WHERE to_id = ANY(${ids as string[]}::text[]) AND from_id = ANY(${rows.map((r) => r.id)}::text[])`;
}

/**
 * Takes the relations to the erased `ids` out of every earlier revision and
 * event of `sources`. An event is not deleted for naming one: what it says of
 * its own record, its end among it, is told nowhere else.
 */
async function dropPastReferences(
  publication: SourcePublication,
  sources: readonly string[],
  ids: readonly string[],
): Promise<void> {
  const { tx } = publication;
  const erasures = await publication.erasures();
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
    const without = past.map((row) => ({ ...row, snapshot: unnamed(erasures, row.snapshot) }));
    for (const batch of writeBatches(without)) {
      await tx.unsafe(
        `UPDATE conditions.${table} t SET snapshot = r.snapshot
           FROM jsonb_to_recordset($1::text::jsonb) AS r(id text, n bigint, snapshot jsonb)
          WHERE t.${id} = r.id AND t.${n} = r.n`,
        [JSON.stringify(batch)],
      );
    }
  }
}

/** Ends and removes all of a holding, in the publication of its sources. */
async function removeHolding(
  publication: SourcePublication,
  tx: RemovalTx,
  ids: readonly string[],
  holding: Holding,
  ctx: EraseContext,
): Promise<void> {
  for (const [sourceId, rows] of bySource(holding.series)) {
    const series = rows.map((row) => row.id);
    await publication.erasePositions(sourceId, "observation", series.map(Number));
    await removeDerived(tx, series, { readings: true });
    await deleteSeriesHistory(tx, series);
    await removeRows(publication, sourceId, "observation_latest", series, { ended: false });
  }
  const current = new Set(holding.records.map((row) => row.id));
  const historical = holding.history.filter((row) => !current.has(row.id));
  for (const [sourceId, rows] of bySource(historical)) {
    for (const cls of REVISIONED_CLASSES) {
      await publication.eraseRecords(
        sourceId,
        cls,
        rows.filter((row) => row.class === cls).map((row) => row.id),
      );
    }
  }
  const erased = [...new Set([...ids, ...current, ...historical.map((row) => row.id)])];
  for (const [sourceId, rows] of bySource(holding.records)) {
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
  await removeTraces(tx, erased);
  for (const [sourceId, rows] of bySource(holding.referring)) {
    await dropReferences(publication, sourceId, rows, erased, ctx);
  }
  const relating = [...namespacesOf(erased), ...holding.referring.map((row) => row.source_id)];
  await dropPastReferences(publication, [...new Set(relating)], erased);
}

/** Another source was found to hold something of the record once the locks were held. */
class MoreSources extends Error {}

/** Runs `work` in the publication of `sources` and of whatever `find` adds to them. */
async function publishingAll<T>(
  sql: postgres.Sql,
  sources: readonly string[],
  ids: readonly string[],
  work: (publication: SourcePublication, holding: Holding) => Promise<T>,
): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return (await sql.begin(async (tx) => {
        await lockInstanceRevision(tx);
        const named = new Set([
          ...sources,
          CROWD_SOURCE_ID,
          ...sourcesOf(await holdingOf(tx, ids)),
        ]);
        const publication = await openSourcePublication(tx, [...named]);
        // A source may have stored or ended something of it while its lock was waited for.
        const holding = await holdingOf(tx, ids);
        if (sourcesOf(holding).some((id) => !named.has(id))) throw new MoreSources();
        return work(publication, holding);
      })) as T;
    } catch (err) {
      if (!(err instanceof MoreSources) || attempt === 5) throw err;
    }
  }
}

/**
 * The operator's erasure of a record (a GDPR request, a takedown), a standing
 * decision rather than an event: from this transaction on nothing of it is
 * stored, whatever brings it ({@link Erasures}), until {@link liftRecord}. What
 * is held of it goes at once: the record is tombstoned `rights_revoked` without
 * its content, its history and earlier events, and an event of its end is left
 * for whoever was given it. So do the readings and offers about it with their
 * history, what was derived from it, and the references to it. Speeds and profiles its readings went
 * into go with them, and are made anew without it.
 *
 * Files are ingest's to write: the archive's listing is withdrawn here, and the
 * instance's revision moves on, which keeps an archive being built from being
 * installed and has every process free its volume at once.
 */
export async function eraseRecord(
  sql: postgres.Sql,
  ref: { class: RevisionedClass; id: string },
  ctx: EraseContext,
): Promise<ErasureOutcome> {
  return (await eraseRecordWithOrigins(sql, ref, ctx)).outcome;
}

/** Removes local and received copies together and reports the peers that supplied them. */
export async function eraseRecordWithOrigins(
  sql: postgres.Sql,
  ref: { class: RevisionedClass; id: string },
  ctx: EraseContext,
): Promise<{ outcome: ErasureOutcome; from: string[] }> {
  const parts = parseRecordId(ref.id);
  if (parts?.class !== ref.class) throw new TypeError("record id and class disagree");
  return publishingAll(sql, [parts.namespace], [ref.id], async (publication, holding) => {
    const { tx } = publication;
    await lockPeerErasures(tx);
    const stood = (await standingErasures(tx)).names(ref.id);
    const statement = await statementOf(tx, ref.id);
    const { origins: from } = await removeReceived(tx, [ref.id]);
    const held =
      from.length +
        holding.records.length +
        holding.history.length +
        holding.series.length +
        holding.referring.length >
      0;
    if (stood && !held) return { outcome: "already erased", from };
    const removal = await stopDerivations(tx);
    await recordErasure(tx, ref.id, ctx.now, "", statement);
    await removeHolding(publication, removal, [ref.id], holding, ctx);
    // No poll admitted before the decision can replace the documents being cleared.
    await endDirectWork(tx, [parts.namespace]);
    await requestRawPurges(tx, [parts.namespace]);
    await tx`DELETE FROM conditions.archive_file`;
    await advanceInstanceRevision(tx, { restricts: true });
    return { outcome: held ? "erased" : "kept out", from };
  });
}

/**
 * Ends the erasure of a record on the operator's word; says whether there was
 * one. What its publisher still states comes back with its next poll; what was
 * held of it before is gone.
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

/**
 * Removes whatever is held of records erased here that was not when they were
 * erased: out of a restored backup, or stored by a source that took no part in
 * the erasure's transaction. Every process's start runs it, every erasure, and
 * the night before its archive is built. Returns how many records it found.
 */
export async function enforceErasures(
  sql: postgres.Sql,
  ctx: Omit<EraseContext, "now"> & { now: () => string },
): Promise<number> {
  const digest = (id: string) => `encode(sha256(convert_to(${id}, 'UTF8')), 'hex')`;
  const standing = (id: string) =>
    `EXISTS (SELECT 1 FROM conditions.federation_tombstone e
              WHERE e.peer_instance_id = '' AND e.record_id_hash = ${digest(id)})`;
  const [any] =
    await sql`SELECT 1 FROM conditions.federation_tombstone WHERE peer_instance_id = '' LIMIT 1`;
  if (any === undefined) return 0;
  const held = await sql.unsafe<{ class: RevisionedClass; id: string }[]>(
    `SELECT DISTINCT split_part(id, ':', 2) AS class, id FROM (
       ${REVISIONED_CLASSES.map(
         (cls) =>
           `SELECT id FROM conditions.${cls} r
             WHERE r.tombstone_reason IS DISTINCT FROM '${ERASURE_REASON}' AND ${standing("r.id")}`,
       ).join(" UNION ALL ")}
       UNION ALL
       SELECT o.record_id FROM conditions.federation_outbox o
        WHERE o.record_id IS NOT NULL AND ${standing("o.record_id")}
       UNION ALL
       SELECT subject FROM (
         SELECT COALESCE(snapshot #>> '{subject,featureId}', snapshot #>> '{subject,situationId}') AS subject
           FROM conditions.federation_outbox WHERE record_class='offer'
         UNION ALL
         SELECT i->>'id' FROM conditions.federation_outbox
           CROSS JOIN LATERAL jsonb_array_elements(snapshot #> '{provenance,derivedFrom,records}') i
          WHERE snapshot #> '{provenance,derivedFrom,records}' IS NOT NULL
       ) inputs WHERE subject IS NOT NULL AND ${standing("subject")}
       UNION ALL
       SELECT o.subject_id FROM conditions.offer o
        WHERE o.tombstone_reason IS DISTINCT FROM '${ERASURE_REASON}' AND ${standing("o.subject_id")}
       UNION ALL
       SELECT l.feature_id FROM (SELECT DISTINCT feature_id FROM conditions.observation_latest
                                  WHERE feature_id IS NOT NULL) l
        WHERE ${standing("l.feature_id")}) found ORDER BY 2`,
  );
  for (const ref of held) {
    await publishingAll(
      sql,
      [parseRecordId(ref.id)?.namespace ?? ""],
      [ref.id],
      async (publication, holding) =>
        removeHolding(publication, await stopDerivations(publication.tx), [ref.id], holding, {
          ...ctx,
          now: ctx.now(),
        }),
    );
  }
  return held.length;
}
