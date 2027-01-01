import { type SeriesKey, validWhilePolled } from "@openconditions/core";
import type postgres from "postgres";
import type { Sql } from "./bulk.js";
import type { LatestCacheWrite, LatestEntry } from "./latest-cache.js";
import {
  creditProvenance,
  keyString,
  type Latest,
  type ObservationWriteContext,
  type PendingSeries,
  type Rec,
  type RestatesDigest,
  seriesRowKey,
  startOf,
} from "./observation-rows.js";
import { pause, RECORDS_PER_TURN } from "./pause.js";
import { expiryOf } from "./record-rows.js";

/** How far each rollup period has finalized, in ms since the epoch. */
export async function rollupFrontiers(tx: postgres.ISql): Promise<Map<string, number>> {
  const rows = await tx<{ period: string; finalized_before: Date }[]>`
    SELECT period, finalized_before FROM conditions.observation_rollup_progress`;
  return new Map(rows.map((r) => [r.period, r.finalized_before.getTime()]));
}

const LATEST_COLUMNS = `l.series_id, l.effective_from, l.since_at, l.reading->'result' AS result, l.reading->'baseline' AS baseline,
            l.reading->>'contentHash' AS content_hash, l.template_hash, l.expires_at, l.contributor_receipt_id,
            CASE WHEN l.retention_days IS NOT NULL AND l.template_hash = r.template_hash THEN
              (SELECT d.id::text FROM conditions.observation_descriptor d
                WHERE d.series_id = l.series_id AND d.template_hash = l.template_hash
                  AND d.receipt_id = l.contributor_receipt_id) END AS descriptor_id,
            l.reading ? 'validUntil' AS ended,
            CASE WHEN l.template_hash = r.template_hash THEN NULL ELSE
            jsonb_build_object('attribution', l.template #> '{provenance,attribution}',
              'upstream', COALESCE(l.template #> '{provenance,upstream}', '[]'::jsonb),
              'mergedSources', COALESCE(l.template #> '{provenance,mergedSources}', '[]'::jsonb)) END AS credit_provenance,
            l.subject_key, l.property, l.qualifier_key, l.source_id`;

export interface LatestLookup {
  key: SeriesKey;
  templateHash?: string;
  credit?: unknown;
}

export async function loadLatest(
  tx: Sql,
  keys: readonly LatestLookup[],
): Promise<Map<string, Latest>> {
  if (keys.length === 0) return new Map();
  type Row = Latest & {
    subject_key: string;
    property: string;
    qualifier_key: string;
    source_id: string;
  };
  const rows = await tx.unsafe<Row[]>(
    `SELECT ${LATEST_COLUMNS}
       FROM conditions.observation_latest l
       JOIN jsonb_to_recordset($1::text::jsonb)
         AS r(subject_key text, property text, qualifier_key text, source_id text,
           template_hash text)
         USING (subject_key, property, qualifier_key, source_id)`,
    [
      JSON.stringify(
        keys.map(({ key: k, templateHash }) => ({
          subject_key: k.subjectKey,
          property: k.property,
          qualifier_key: k.qualifierKey,
          source_id: k.sourceId,
          template_hash: templateHash,
        })),
      ),
    ],
  );
  const incoming = new Map(keys.map((lookup) => [keyString(lookup.key), lookup]));
  const latest = new Map<string, Latest>();
  for (const row of rows) {
    const key = seriesRowKey(row, row.source_id);
    // SQL NULL is only the hash-match arm; the fallback always returns a
    // JSON object. Keep shared credit off the wire in both directions.
    if (row.credit_provenance === null) {
      const credit = incoming.get(key)?.credit;
      if (credit === undefined) throw new Error("Matching template lacks incoming credit");
      row.credit_provenance = credit;
    }
    latest.set(key, row);
  }
  return latest;
}

export interface CacheLookupContext {
  tx: Sql;
  ctx: ObservationWriteContext;
  cache: LatestCacheWrite;
  hash: (draft: Rec) => string;
  restates: RestatesDigest;
}

/**
 * The series of a slice whose one reading this poll its cache entry shows
 * the series already holds, as the comparison in `writeSeries` would find
 * it: the same content, or for a polled series a restatement of the reading
 * in effect or an older state, with no expiry to move. An entry is only what
 * this process last saw of a row, so each is checked against its row, in
 * one query: it stands while the row still holds the reading it describes
 * (its template and content hashes cover the result, credit, baseline, times and validity
 * the comparison reads, and every writer of a row's reading writes its hash
 * anew), its expiry, and for a freshly acquired poll a receipt. A row any
 * other writer changed since (a complete poll ending its series, an expiry
 * moved, the sweep, an operator), or a write
 * that rolled back, fails the check, and its series is compared as without
 * the cache. What passes would have been counted unchanged and written
 * nothing, so it is not read back at all.
 */
export async function cachedUnchanged(
  lookup: CacheLookupContext,
  slice: readonly (readonly [string, PendingSeries])[],
  hashes: Map<Rec, string>,
): Promise<Set<string>> {
  const { tx, ctx, cache, hash: hashOf, restates } = lookup;
  const candidates: { key: string; entry: LatestEntry }[] = [];
  let handled = 0;
  for (const [k, { drafts }] of slice) {
    if (++handled % RECORDS_PER_TURN === 0) await pause();
    const entry = cache.get(k);
    const draft = drafts[0];
    if (entry === undefined || drafts.length !== 1 || draft === undefined) continue;
    // A draft the comparison cannot weigh is left to it, to fail there as it does.
    try {
      const hash = hashOf(draft);
      hashes.set(draft, hash);
      if (expiryOf(draft) !== entry.expiresAt) continue;
      if (validWhilePolled(ctx.registry, draft)) {
        const featureId = (draft["subject"] as Rec)["featureId"] as string;
        if (entry.ended || entry.restates === undefined || ctx.changedFeatures?.has(featureId)) {
          continue;
        }
        const holds =
          startOf(draft) < entry.effectiveFrom ||
          ((hash === entry.contentHash || draft["validUntil"] === undefined) &&
            restates(draft["result"], creditProvenance(draft), draft["baseline"] ?? null) ===
              entry.restates);
        if (!holds) continue;
      } else if (
        hash !== entry.contentHash ||
        restates(draft["result"], creditProvenance(draft), draft["baseline"] ?? null) !==
          entry.restates
      ) {
        continue;
      }
    } catch {
      continue;
    }
    candidates.push({ key: k, entry });
  }
  if (candidates.length === 0) return new Set();
  const stale = await tx.unsafe<{ i: number }[]>(
    `SELECT c.i
       FROM jsonb_to_recordset($1::text::jsonb)
         AS c(i int, series_id bigint, content_hash text, template_hash text, expires_at bigint)
       LEFT JOIN conditions.observation_latest l ON l.series_id = c.series_id
      WHERE l.series_id IS NULL
         OR l.reading->>'contentHash' IS DISTINCT FROM c.content_hash
         OR (c.template_hash IS NOT NULL AND l.template_hash IS DISTINCT FROM c.template_hash)
         OR floor(extract(epoch FROM l.expires_at) * 1000)::bigint IS DISTINCT FROM c.expires_at`,
    [
      JSON.stringify(
        candidates.map(({ entry }, i) => ({
          i,
          series_id: entry.seriesId,
          content_hash: entry.contentHash,
          template_hash: entry.templateHash,
          expires_at: entry.expiresAt,
        })),
      ),
    ],
  );
  const failed = new Set(stale.map((r) => r.i));
  return new Set(candidates.filter((_, i) => !failed.has(i)).map((c) => c.key));
}
