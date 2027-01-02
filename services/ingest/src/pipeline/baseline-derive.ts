import { CONTRIBUTOR_RECEIPT_VERSION, noneWithheld } from "@openconditions/core";
import { deriving, histogramPercentileKph } from "@openconditions/storage";
import type postgres from "postgres";
import type { BeforeBatch } from "../capacity/jobs.js";

type Sql = postgres.Sql;

/**
 * Window deriveBaselines reads. MUST be <= the hourly rollup's retention (35
 * days by default) — the rollup is the only history there is, so asking for
 * more days than are kept does not widen the window, it just misdescribes it.
 */
const BASELINE_WINDOW_DAYS = 28;

/**
 * How many measurement sites one statement derives. A batch is its own
 * transaction: the 28 days of a thousand sites' hours, about half a million
 * rollup rows, aggregate in memory in a few seconds, so no snapshot is held
 * long enough to stop vacuum from cleaning up the rows the polls replace.
 */
const BASELINE_BATCH_SITES = 1000;

/**
 * Recomputes the derived free-flow baseline of each measurement site from the
 * hourly `traffic.speed` rollup: the 85th percentile of its speeds over the
 * window, as the overall (dow_bucket = -1, tod_bucket = -1) row keyed by the
 * subject key of the site's speed series, when it has at least minSamples.
 * The free flow is read from that row alone (`loadBaselineMap`); typical
 * speeds per weekday and hour are the segment profiles' (`segment-profile.ts`).
 *
 * Reads the hourly rollup, not the raw readings: raw speed history keeps only
 * a few days, so the 28-day window exists solely in the rollup. Each row
 * carries its hour's speed distribution as a sparse histogram, so the hours
 * are merged by summing counts per bin and the p85 read off the cumulative
 * distribution. Bin 0 (below 2 km/h) is left out: standstills are kept as
 * data, but a queue's zeros are not a free-flow speed and must not drag the
 * p85 down nor make up the sample count.
 *
 * The lineage (receipts, licences, contributing sources) is that of the hours
 * with a moving speed. Their receipts' permissions are worked out once per
 * distinct receipt set of a series, not once per hour: the sets are few.
 * Sites are derived {@link BASELINE_BATCH_SITES} at a time, none of a source
 * whose data may not be worked into products.
 */
export async function deriveBaselines(
  sql: Sql,
  opts: {
    windowDays?: number;
    minSamples?: number;
    batchSites?: number;
    beforeBatch?: BeforeBatch;
  } = {},
): Promise<{ upserted: number }> {
  const windowDays = opts.windowDays ?? BASELINE_WINDOW_DAYS;
  const minSamples = opts.minSamples ?? 30;
  const batchSites = opts.batchSites ?? BASELINE_BATCH_SITES;
  const p85 = histogramPercentileKph(sql, 0.85);
  const derivable = sql.unsafe(noneWithheld("observation_latest.source_id", "derive"));
  const sites = await sql<{ subject_key: string }[]>`
    SELECT subject_key FROM conditions.observation_latest
     WHERE property = 'traffic.speed' AND component_key IS NULL AND ${derivable}
    UNION
    SELECT subject_key FROM conditions.sensor_baseline
     WHERE method='derived' AND dow_bucket=-1 AND tod_bucket=-1
     ORDER BY subject_key`;
  let upserted = 0;
  for (let i = 0; i < sites.length; i += batchSites) {
    const keys = sites.slice(i, i + batchSites).map((s) => s.subject_key);
    // Keep an explicit series_id filter so a batch can probe the primary key
    // instead of scanning the entire rollup for its join.
    const rows = await deriving(sql, async (tx) => {
      await opts.beforeBatch?.(tx);
      return tx<{ subject_key: string }[]>`
      WITH series AS MATERIALIZED (
        SELECT series_id, subject_key, source_id AS source, location_changed_at,
               md5((template->'location')::text) AS location_hash
          FROM conditions.observation_latest
         WHERE subject_key = ANY(${keys}::text[]) AND property = 'traffic.speed'
           AND component_key IS NULL AND ${derivable}
      ), sites AS (
        -- Qualifiers of one site must agree on its current position. Never
        -- combine a move hour with clean hours from either side of the move.
        SELECT subject_key, min(location_hash) AS location_hash, max(location_changed_at) AS moved
          FROM series GROUP BY subject_key
        HAVING min(location_hash) = max(location_hash) AND count(location_hash)=count(*)
      ), hours AS MATERIALIZED (
        SELECT s.subject_key, h.series_id, h.hour_utc, h.bins, h.counts,
               h.contributor_receipt_ids, h.lineage_complete
          FROM conditions.observation_rollup_hourly h
          JOIN series s USING (series_id) JOIN sites t USING (subject_key)
         WHERE h.series_id = ANY(ARRAY(SELECT series_id FROM series))
           AND h.hour_utc > now() - make_interval(days => ${windowDays}) AND h.hour_utc <= now()
           -- Backfills can precede the first current template. A time
           -- boundary alone cannot prove where those speeds were measured.
           AND h.location_hash = t.location_hash
           AND (t.moved IS NULL OR h.hour_utc >= t.moved)
           AND EXISTS (SELECT 1 FROM unnest(h.bins) bin WHERE bin > 0)
      ), moving AS NOT MATERIALIZED (
        -- Keep the expanded bins out of the temporary store. Both aggregates
        -- can read the same compact hours.
        SELECT h.subject_key, h.hour_utc, u.bin, u.cnt
          FROM hours h CROSS JOIN LATERAL unnest(h.bins, h.counts) u(bin, cnt)
         WHERE u.bin > 0
      ), recent AS (
        -- Counting backwards finds when the minimum sample count will be
        -- lost, even if the next nightly refresh fails or never runs.
        SELECT subject_key, hour_utc,
          sum(sum(cnt)) OVER (PARTITION BY subject_key ORDER BY hour_utc DESC) AS samples
          FROM moving GROUP BY subject_key, hour_utc
      ), deadlines AS (
        SELECT subject_key, max(hour_utc) + make_interval(days => ${windowDays}) AS valid_until
          FROM recent WHERE samples >= ${minSamples} GROUP BY subject_key
      ), receipts AS (
        SELECT DISTINCT series_id, contributor_receipt_ids, lineage_complete FROM hours
      ), cum AS (
        SELECT subject_key, bin,
          sum(c) OVER (PARTITION BY subject_key ORDER BY bin
            ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS cum_c,
          sum(c) OVER (PARTITION BY subject_key) AS total
          FROM (SELECT subject_key, bin, sum(cnt)::bigint AS c
                  FROM moving GROUP BY subject_key, bin) merged
      ), medians AS (
        SELECT subject_key, ${p85} AS free_flow_kph, max(total)::int AS sample_count
          FROM cum GROUP BY subject_key HAVING max(total) >= ${minSamples}
      ), lineage AS (
        SELECT s.subject_key, min(s.source) AS source,
          array_agg(DISTINCT s.source ORDER BY s.source) AS contributing,
          conditions.flow_permission_union(jsonb_agg(to_jsonb(r.permission_licenses)))
            AS permission_licenses,
          bool_and(r.permission_licenses IS NOT NULL) AS complete,
          ARRAY(SELECT DISTINCT id FROM jsonb_array_elements_text(
            jsonb_path_query_array(jsonb_agg(r.contributor_receipt_ids), '$[*][*]')) id
            ORDER BY id) AS receipt_ids
          FROM (SELECT r.*, conditions.flow_receipt_permissions(r.contributor_receipt_ids,
                  r.lineage_complete, ${CONTRIBUTOR_RECEIPT_VERSION}) AS permission_licenses
                  FROM receipts r) r
          JOIN series s USING (series_id)
         GROUP BY s.subject_key
      ), retired AS (
        DELETE FROM conditions.sensor_baseline b
         WHERE b.subject_key = ANY(${keys}::text[]) AND b.method='derived'
           AND b.dow_bucket=-1 AND b.tod_bucket=-1
           AND NOT EXISTS (SELECT FROM medians m WHERE m.subject_key=b.subject_key)
      )
      INSERT INTO conditions.sensor_baseline
        (subject_key, source, dow_bucket, tod_bucket, free_flow_kph, method, sample_count,
         computed_at, contributor_receipt_ids, lineage_complete, permission_licenses, contributing,
         location_hash, location_changed_at, valid_until)
      SELECT m.subject_key, l.source, -1, -1, m.free_flow_kph, 'derived', m.sample_count, now(),
        l.receipt_ids, l.complete, l.permission_licenses, l.contributing, t.location_hash, t.moved, d.valid_until
        FROM medians m JOIN lineage l USING (subject_key)
        JOIN sites t USING (subject_key) JOIN deadlines d USING (subject_key)
      ON CONFLICT (subject_key, dow_bucket, tod_bucket, method) DO UPDATE SET
        free_flow_kph = EXCLUDED.free_flow_kph, source = EXCLUDED.source,
        sample_count = EXCLUDED.sample_count, computed_at = EXCLUDED.computed_at,
        location_hash = EXCLUDED.location_hash, location_changed_at = EXCLUDED.location_changed_at,
        valid_until = EXCLUDED.valid_until,
        contributor_receipt_ids = EXCLUDED.contributor_receipt_ids,
        lineage_complete = EXCLUDED.lineage_complete,
        permission_licenses = EXCLUDED.permission_licenses, contributing = EXCLUDED.contributing
      RETURNING subject_key`;
    });
    upserted += rows.length;
  }
  return { upserted };
}
