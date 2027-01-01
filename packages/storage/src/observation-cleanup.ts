import type postgres from "postgres";
import { isLockTimeout } from "./db-timeouts.js";
import { stopDerivations } from "./derivations.js";
import { openSourcePublication } from "./publication.js";
import { removeRows } from "./published-rows.js";

type Tx = postgres.TransactionSql;
const scans = {
  descriptor: ["observation_descriptor", "id", "bigint", "template #>> '{provenance,sourceId}'"],
  series: ["observation_latest", "series_id", "bigint", "source_id"],
  receipt: ["contributor_receipt", "id", "text", "provenance->>'sourceId'"],
} as const;
type Kind = keyof typeof scans;
interface Options {
  now: string;
  historyDays: number;
  batchSize?: number;
}
type Candidate = { id: string; source: string | null };

/** A pass has a finite end even if new series arrive faster than maintenance. */
async function nextPage(tx: Tx, kind: Kind, limit: number) {
  const [table, key, type, source] = scans[kind];
  await tx`INSERT INTO conditions.observation_cleanup(kind) VALUES (${kind}) ON CONFLICT DO NOTHING`;
  const [state] =
    await tx`SELECT after_id,through_id FROM conditions.observation_cleanup WHERE kind=${kind} FOR UPDATE NOWAIT`;
  const rows = await tx.unsafe<(Candidate & { through: string })[]>(
    `
    WITH boundary AS (SELECT coalesce($2::${type}, (SELECT max(${key}) FROM conditions.${table})) AS last)
    SELECT ${key}::text AS id, ${source} AS source, last::text AS through
      FROM conditions.${table}, boundary
     WHERE ${key} > $1::${type} AND ${key} <= last
     ORDER BY ${table}.${key} LIMIT $3`,
    [state?.after_id ?? (type === "text" ? "" : "0"), state?.through_id ?? null, limit],
  );
  const last = rows.at(-1);
  const more = last && rows.length === limit && last.id !== last.through;
  await tx`UPDATE conditions.observation_cleanup SET after_id=${more ? last.id : null}, through_id=${more ? last.through : null} WHERE kind=${kind}`;
  return rows;
}

/**
 * Try the same source locks as publication, then check dependencies in a new
 * statement. A concurrent acquisition either pins its owners before our check,
 * skips this pass, or recreates the metadata after we commit. Never wait for a
 * source here. A busy one must not hold up the rest of the scan.
 */
async function available(tx: Tx, page: Candidate[]) {
  const sources = [...new Set(page.flatMap((c) => (c.source === null ? [] : [c.source])))];
  const locked = await tx<
    { source: string }[]
  >`SELECT source FROM unnest(${sources}::text[]) s(source)
    WHERE pg_try_advisory_xact_lock(hashtext(source))`;
  const held = new Set(locked.map((r) => r.source));
  return page.filter((c) => c.source === null || held.has(c.source));
}

async function pruneDescriptors(tx: Tx, ids: string[]) {
  // Probe by series through each partition's primary key. No extra sample index.
  return (
    await tx`DELETE FROM conditions.observation_descriptor d
     WHERE d.id=ANY(${ids}::bigint[]) AND NOT EXISTS (
       SELECT FROM conditions.observation o
        WHERE o.series_id=d.series_id AND o.descriptor_id=d.id OFFSET 0)`
  ).count;
}

// Keep each lookup independent so a popular receipt can stop on the first
// matching row. A hash collision never establishes or rules out ownership.
const noDerivedOwner = [
  "observation_rollup_hourly",
  "observation_rollup_daily",
  "sensor_baseline",
  "segment_profile",
]
  .map(
    (table) => `NOT EXISTS (SELECT FROM conditions.${table}
      WHERE cardinality(contributor_receipt_ids)=1
        AND hashtext(contributor_receipt_ids[array_lower(contributor_receipt_ids,1)])=hashtext(r.id)
        AND contributor_receipt_ids @> ARRAY[r.id] OFFSET 0)
    AND NOT EXISTS (SELECT FROM conditions.${table}
      WHERE cardinality(contributor_receipt_ids)>1
        AND contributor_receipt_ids @> ARRAY[r.id] OFFSET 0)`,
  )
  .join(" AND ");

async function pruneReceipts(tx: Tx, ids: string[]) {
  // Every retained sample pins its receipt through its descriptor, even
  // after removal of the latest row. Summaries and derived products can
  // outlive both. Evidence and revisions keep their own inline provenance.
  return (
    await tx`DELETE FROM conditions.contributor_receipt r WHERE r.id=ANY(${ids}::text[])
    AND NOT EXISTS (SELECT FROM conditions.observation_latest l WHERE hashtext(l.contributor_receipt_id)=hashtext(r.id) AND l.contributor_receipt_id=r.id OFFSET 0)
    AND NOT EXISTS (SELECT FROM conditions.observation_descriptor d WHERE hashtext(d.receipt_id)=hashtext(r.id) AND d.receipt_id=r.id OFFSET 0)
    AND ${tx.unsafe(noDerivedOwner)}`
  ).count;
}

async function pruneSeries(tx: Tx, rows: Candidate[], opts: Options) {
  const publication = await openSourcePublication(tx, [
    ...new Set(rows.flatMap((r) => (r.source === null ? [] : [r.source]))),
  ]);
  const cutoff = new Date(Date.parse(opts.now) - opts.historyDays * 86_400_000);
  const ids = rows.map((r) => r.id);
  // Only ended feed readings and abandoned traffic sensors. Current, future,
  // crowd, peer and fused rows have independent lifetimes. The FK on summaries
  // cascades, so their absence must be proved before removing the registry row.
  const expired = await tx<
    (Candidate & { ended: boolean })[]
  >`SELECT l.series_id::text AS id,l.source_id AS source,
       (l.expires_at IS NOT NULL OR l.reading ? 'validUntil') AS ended
    FROM conditions.observation_latest l
    WHERE l.series_id=ANY(${ids}::bigint[]) AND l.access_mode='bulk'
      AND l.updated_at < ${cutoff} AND l.effective_from < ${cutoff}
      AND l.template #>> '{provenance,origin}'='feed'
      AND (l.expires_at < ${cutoff} OR (l.reading->>'validUntil')::timestamptz < ${cutoff}
        OR (l.expires_at IS NULL AND NOT (l.reading ? 'validUntil')
          AND NOT (l.reading ? 'forecast') AND l.feature_id IS NOT NULL
          AND (l.property='traffic.speed' OR
            (l.component_key IS NOT NULL AND l.property IN ('traffic.occupancy','traffic.volume')))
          AND NOT EXISTS (SELECT FROM conditions.feature f WHERE f.id=l.feature_id AND f.tombstoned_at IS NULL)))
      AND NOT EXISTS (SELECT FROM conditions.observation o WHERE o.series_id=l.series_id OFFSET 0)
      AND NOT EXISTS (SELECT FROM conditions.observation_rollup_hourly h WHERE h.series_id=l.series_id)
      AND NOT EXISTS (SELECT FROM conditions.observation_rollup_daily d WHERE d.series_id=l.series_id)
      AND NOT EXISTS (SELECT FROM conditions.sensor_baseline b WHERE b.subject_key=l.subject_key)`;
  if (!expired.length) return 0;
  // Join one bounded set of candidates to each stream of references. Testing
  // array overlap with a whole batch would search up to 5,000 ids per segment.
  const candidates = expired.map((r) => r.id);
  const references = await tx<{ id: string }[]>`
    SELECT DISTINCT id::text FROM (
      SELECT unnest(speed_sites) AS id FROM conditions.segment_speed
      UNION ALL SELECT unnest(speed_sites) FROM conditions.segment_observation
      UNION ALL SELECT series_id FROM conditions.travel_time_speed
    ) used JOIN unnest(${candidates}::bigint[]) candidates(id) USING(id)`;
  const used = new Set(references.map((r) => r.id));
  const removable = expired.filter((r) => !used.has(r.id));
  const bySource = new Map<string, { keys: string[]; ended: boolean }>();
  for (const { source, id, ended } of removable) {
    if (source === null) throw new Error("Missing observation source");
    const group = bySource.get(source) ?? { keys: [], ended: true };
    group.keys.push(id);
    group.ended &&= ended;
    bySource.set(source, group);
  }
  for (const [source, { keys, ended }] of bySource) {
    await removeRows(publication, source, "observation_latest", keys, { ended });
  }
  return removable.length;
}

/** One independently committed, restartable page per owner kind per sweep. */
export async function pruneObservationMetadata(sql: postgres.Sql, opts: Options) {
  const limit = opts.batchSize ?? 5000;
  if (!Number.isInteger(limit) || limit < 1 || limit > 5000)
    throw new RangeError("Invalid metadata batch size");
  let busy = 0;
  const scan = async (kind: Kind) => {
    try {
      return (await sql.begin(async (tx) => {
        const page = await nextPage(tx, kind, limit);
        if (!page.length) return 0;
        const rows = await available(tx, page);
        busy += page.length - rows.length;
        if (!rows.length) return 0;
        const ids = rows.map((r) => r.id);
        if (kind === "descriptor") return pruneDescriptors(tx, ids);
        await stopDerivations(tx, { nowait: true });
        return kind === "series" ? pruneSeries(tx, rows, opts) : pruneReceipts(tx, ids);
      })) as number;
    } catch (err) {
      if (!isLockTimeout(err)) throw err;
      busy++;
      return 0;
    }
  };
  const descriptors = await scan("descriptor");
  const series = await scan("series");
  const receipts = await scan("receipt");
  return { descriptors, series, receipts, busy };
}
