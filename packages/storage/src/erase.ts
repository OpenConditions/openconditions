import {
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
import { insertRows } from "./bulk.js";
import { updateCanonicalView } from "./canonical-view.js";
import { type RemovalTx, removeDerived, stopDerivations } from "./derivations.js";
import { advanceInstanceRevision } from "./instance-state.js";
import { deleteSeriesHistory } from "./observation-partitions.js";
import { CROWD_SOURCE_ID, openSourcePublication, type SourcePublication } from "./publication.js";
import { removeRows, restateRecords } from "./published-rows.js";
import { ERASURE_REASON, type RecordChange } from "./record-events.js";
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
  /** Readings about it. */
  series: { id: string; source_id: string }[];
  /** Records that only refer to it, which stay without the reference. */
  referring: { class: RevisionedClass; id: string; source_id: string }[];
}

/** The holding of the records `ids`, whatever became of them since. */
async function holdingOf(tx: Tx, ids: readonly string[]): Promise<Holding> {
  const wanted = ids as string[];
  const refs = wanted.map((id) => ({ provenance: { derivedFrom: { records: [{ id }] } } }));
  const sources = [...new Set(wanted.map((id) => parseRecordId(id)?.namespace ?? ""))];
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
  const series = await tx<Holding["series"]>`
    SELECT series_id::text AS id, source_id FROM conditions.observation_latest
     WHERE feature_id = ANY(${wanted}::text[]) AND source_id <> ALL(${[...FUSED_SOURCE_IDS]}::text[])
     ORDER BY series_id`;
  const referring = await tx<Holding["referring"]>`
    SELECT DISTINCT r.from_class AS class, r.from_id AS id,
           COALESCE(s.source_id, f.source_id, o.source_id) AS source_id
      FROM conditions.record_relation r
      LEFT JOIN conditions.situation s ON r.from_class = 'situation' AND s.id = r.from_id
      LEFT JOIN conditions.feature f ON r.from_class = 'feature' AND f.id = r.from_id
      LEFT JOIN conditions.offer o ON r.from_class = 'offer' AND o.id = r.from_id
     WHERE r.to_id = ANY(${wanted}::text[]) AND r.from_id <> ALL(${wanted}::text[])
       AND COALESCE(s.source_id, f.source_id, o.source_id) IS NOT NULL
     ORDER BY 1, 2`;
  return { records, series, referring };
}

const sourcesOf = ({ records, series, referring }: Holding) =>
  [...records, ...series, ...referring].map((row) => row.source_id);

function bySource<T extends { source_id: string }>(rows: readonly T[]): [string, T[]][] {
  const grouped = new Map<string, T[]>();
  for (const row of rows) grouped.set(row.source_id, [...(grouped.get(row.source_id) ?? []), row]);
  return [...grouped];
}

/** What the situation `id` says, by its digest, and the live ones of its source that say exactly that under other ids. */
async function restatementsOf(
  tx: Tx,
  id: string,
): Promise<{ ids: string[]; statement: string | null }> {
  const [row] = await tx<{ record: Rec }[]>`
    SELECT record FROM conditions.situation WHERE id = ${id}`;
  const statement = row === undefined ? undefined : statementDigest(row.record);
  if (statement === undefined) return { ids: [], statement: null };
  const alike = await tx<{ id: string; record: Rec }[]>`
    SELECT t.id, t.record FROM conditions.situation r
      JOIN conditions.situation t ON t.source_id = r.source_id AND t.kind = r.kind
       AND t.geom && r.geom AND ST_OrderingEquals(t.geom, r.geom)
       AND t.id <> r.id AND t.tombstoned_at IS NULL
     WHERE r.id = ${id}`;
  const ids = alike.filter((r) => statementDigest(r.record) === statement).map((r) => r.id);
  return { ids, statement };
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

/**
 * Takes the relations to erased records out of the live ones that have them, at a
 * new revision, and deletes the earlier revisions that named them. Their sources
 * may go on stating the relation: it is left out of what they state as well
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
  const named = JSON.stringify(ids.map((id) => [{ ref: { id } }]));
  for (const cls of REVISIONED_CLASSES) {
    const of = rows.filter((row) => row.class === cls).map((row) => row.id);
    const stored = await loadRecords(tx, sourceId, cls, of);
    const changes = [...stored.values()].flatMap((before): RecordChange[] => {
      if (before["tombstone"] !== undefined) return [];
      const { evidence, ...record } = erasures.withoutRelations(before);
      const after: Rec = {
        ...record,
        contentHash: contentHash(record),
        revision: (record["revision"] as number) + 1,
        recordedAt: ctx.now,
      };
      return [{ before, after: evidence === undefined ? after : { ...after, evidence } }];
    });
    if (changes.length === 0) continue;
    const records = changes.map(({ after: { evidence: _evidence, ...record } }) => record);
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
    await publication.journal(sourceId, cls, changes);
    await tx.unsafe(
      `DELETE FROM conditions.${cls}_revision WHERE ${cls}_id = ANY($1::text[])
          AND snapshot -> 'relations' @> ANY(ARRAY(SELECT jsonb_array_elements($2::text::jsonb)))`,
      [of, named],
    );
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
    await removeDerived(tx, series, { readings: true });
    await deleteSeriesHistory(tx, series);
    await removeRows(publication, sourceId, "observation_latest", series, { ended: false });
  }
  const erased = [...new Set([...ids, ...holding.records.map((row) => row.id)])];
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
 * for whoever was given it. So do situations that say the same under another id,
 * the readings and offers about it with their history, what was derived from any
 * of them, and the references to it. Speeds and profiles its readings went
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
  const parts = parseRecordId(ref.id);
  if (parts?.class !== ref.class) throw new TypeError("record id and class disagree");
  return publishingAll(sql, [parts.namespace], [ref.id], async (publication, holding) => {
    const { tx } = publication;
    const stood = (await standingErasures(tx)).names(ref.id);
    const held = holding.records.length + holding.series.length + holding.referring.length > 0;
    if (stood && !held) return "already erased";
    const removal = await stopDerivations(tx);
    const { ids: alike, statement } = await restatementsOf(tx, ref.id);
    const ids = [ref.id, ...alike];
    for (const id of ids) await recordErasure(tx, id, ctx.now, "", statement);
    const all = alike.length === 0 ? holding : await holdingOf(tx, ids);
    await removeHolding(publication, removal, ids, all, ctx);
    await tx`DELETE FROM conditions.archive_file`;
    await advanceInstanceRevision(tx, { restricts: true });
    return held ? "erased" : "kept out";
  });
}

/**
 * Ends the erasure of a record on the operator's word; says whether there was
 * one. What its publisher still states comes back with its next poll; what was
 * held of it before is gone.
 */
export async function liftRecord(sql: postgres.Sql, id: string): Promise<boolean> {
  return sql.begin(async (tx) => {
    if (!(await liftErasure(tx, id))) return false;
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
