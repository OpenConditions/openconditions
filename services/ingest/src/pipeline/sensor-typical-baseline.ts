import { CONTRIBUTOR_RECEIPT_VERSION, timeZoneAt } from "@openconditions/core";
import { histogramPercentileKph, rollupRetentionDaysFromEnv } from "@openconditions/storage";
import type postgres from "postgres";
import {
  getHolidayDatesInRange,
  type HolidayOverrides,
  holidayCalendarFingerprint,
  isFractionalHourTimezone,
  parseHolidayOverrides,
  resolveHolidayJurisdiction,
} from "./holidays/index.js";

type Sql = postgres.Sql;

/** Fixed PostgreSQL advisory lock key for single-flight typical-baseline derivation. */
const TYPICAL_BASELINE_LOCK_KEY = 0x6f635f74; // 'oc_t'

/** Default half-life (days) for exponential recency weighting across local dates. */
export const TYPICAL_RECENCY_HALF_LIFE_DAYS = 14;

/** Minimum hourly rollup retention (days) required to derive trustworthy day-of-week typicals. */
export const TYPICAL_MIN_WINDOW_DAYS = 21;

export interface DeriveSensorTypicalBaselinesOpts {
  /** Rollup lookback window in days. Defaults to `rollupRetentionDaysFromEnv().hourly`. */
  windowDays?: number;
  /** Minimum retention window required (defaults to 21; fail-closed if `windowDays < minWindowDays`). */
  minWindowDays?: number;
  /** Minimum distinct calendar days required per `(subject_key, dow, tod_hour)` bucket (default 3). */
  minDays?: number;
  /** Minimum raw samples across those days per bucket (default 12). */
  minSamples?: number;
  /** Recency decay half-life in days (default 14). */
  halfLifeDays?: number;
  /** Number of sites processed per batch transaction (default 500). */
  batchSize?: number;
  /** Optional holiday overrides (defaults to parsing `process.env.OPENCONDITIONS_HOLIDAY_OVERRIDES`). */
  holidayOverrides?: HolidayOverrides;
  /** Optional warning sink for invalid override entries or skipped runs. */
  onWarning?: (message: string) => void;
}

export interface DeriveSensorTypicalBaselinesResult {
  upserted: number;
  deleted: number;
  sitesProcessed: number;
  sitesSkippedFractionalTz: number;
  skippedReason?: "retention_window_too_short" | "lock_busy";
}

interface SiteMeta {
  seriesId: number;
  subjectKey: string;
  sourceId: string;
  lat: number;
  lng: number;
  country: string | null;
  subdivision: string | null;
  region: string | null;
}

/**
 * Derives per-site recency-weighted, holiday-aware `(dow, tod_hour)` typical
 * speed baselines (`p50` + `p25`) from finalized `observation_rollup_hourly`
 * buckets into `conditions.sensor_typical_baseline`.
 *
 * Key invariants:
 * - Graph-independent (keyed by `subject_key`, so Monday `road_segment` rebuilds
 *   never blank typical baselines).
 * - Fails closed when hourly rollup retention < `minWindowDays` (21 days) or for
 *   fractional-hour UTC offsets (e.g. +05:30) where UTC hourly buckets straddle
 *   two local hours.
 * - Excludes weekday public holidays BEFORE lineage & histogram aggregation so
 *   holiday traffic neither depresses weekday baselines nor contaminates lineage.
 * - Normalizes each local calendar date's histogram mass to 1.0 before applying
 *   14-day half-life exponential recency decay, preventing higher-cadence days
 *   from dominating older/lower-cadence days.
 * - Atomically upserts qualified buckets and deletes aged-out/unqualified buckets
 *   for each covered batch of `subject_key`s inside one transaction.
 */
export async function deriveSensorTypicalBaselines(
  sql: Sql,
  now: () => string,
  opts: DeriveSensorTypicalBaselinesOpts = {},
): Promise<DeriveSensorTypicalBaselinesResult> {
  const windowDays = opts.windowDays ?? rollupRetentionDaysFromEnv().hourly;
  const minWindowDays = opts.minWindowDays ?? TYPICAL_MIN_WINDOW_DAYS;
  if (windowDays < minWindowDays) {
    opts.onWarning?.(
      `Skipping sensor_typical_baseline derivation: hourly rollup window (${windowDays}d) < minimum (${minWindowDays}d)`,
    );
    return {
      upserted: 0,
      deleted: 0,
      sitesProcessed: 0,
      sitesSkippedFractionalTz: 0,
      skippedReason: "retention_window_too_short",
    };
  }

  const minDays = opts.minDays ?? 3;
  const minSamples = opts.minSamples ?? 12;
  const halfLifeDays = opts.halfLifeDays ?? TYPICAL_RECENCY_HALF_LIFE_DAYS;
  const batchSize = Math.max(1, opts.batchSize ?? 500);
  const overrides =
    opts.holidayOverrides ??
    parseHolidayOverrides(process.env.OPENCONDITIONS_HOLIDAY_OVERRIDES, opts.onWarning);
  const fingerprint = holidayCalendarFingerprint(overrides);

  const asOfIso = now();
  const asOfDate = new Date(asOfIso);
  // Finalized hourly cutoff: strictly before the current UTC hour so partial hours never enter.
  const cutoffEndDate = new Date(asOfDate.getTime());
  cutoffEndDate.setUTCMinutes(0, 0, 0);
  const cutoffEndIso = cutoffEndDate.toISOString();
  const cutoffStartDate = new Date(cutoffEndDate.getTime() - windowDays * 86_400_000);
  const cutoffStartIso = cutoffStartDate.toISOString();

  // Pad holiday date range by +/- 1 day to cover UTC-12..UTC+14 local date offsets cleanly.
  const holidayFromIso = new Date(cutoffStartDate.getTime() - 86_400_000)
    .toISOString()
    .slice(0, 10);
  const holidayToIso = new Date(cutoffEndDate.getTime() + 86_400_000).toISOString().slice(0, 10);

  // Pin a single connection for the session-level advisory lock so batches can
  // commit independently while preventing concurrent derivation runs.
  const lockConn = await sql.reserve();
  let lockAcquired = false;
  try {
    const [lockRow] = await lockConn<{ locked: boolean }[]>`
      SELECT pg_try_advisory_lock(${TYPICAL_BASELINE_LOCK_KEY}) AS locked`;
    if (!lockRow?.locked) {
      return {
        upserted: 0,
        deleted: 0,
        sitesProcessed: 0,
        sitesSkippedFractionalTz: 0,
        skippedReason: "lock_busy",
      };
    }
    lockAcquired = true;

    const sites = await lockConn<SiteMeta[]>`
      SELECT
        l.series_id AS "seriesId",
        l.subject_key AS "subjectKey",
        l.source_id AS "sourceId",
        ST_Y(ST_PointOnSurface(l.geom)) AS lat,
        ST_X(ST_PointOnSurface(l.geom)) AS lng,
        src.country,
        src.subdivision,
        reg.region
      FROM conditions.observation_latest l
      LEFT JOIN conditions.source src ON src.id = l.source_id
      LEFT JOIN LATERAL (
        SELECT min(r.region) AS region
        FROM conditions.sensor_segment ss
        JOIN conditions.road_segment rs ON rs.segment_id = ss.segment_id
        JOIN conditions.osm_road r ON r.way_id = rs.way_id
        WHERE ss.subject_key = l.subject_key
      ) reg ON TRUE
      WHERE l.property = 'traffic.speed'
        AND l.component_key IS NULL
        AND l.geom IS NOT NULL
      ORDER BY l.subject_key`;

    // Group sites by (timeZone, holidayJurisdiction) so SQL evaluates one clean
    // timezone and one holiday date array per batch.
    const groups = new Map<
      string,
      { tz: string; jurisdiction: string | null; subjectKeys: string[] }
    >();
    let sitesSkippedFractionalTz = 0;
    const activeSubjectKeys = new Set<string>();

    for (const site of sites) {
      const tz = timeZoneAt(site.lat, site.lng);
      if (!tz || isFractionalHourTimezone(tz, asOfDate)) {
        sitesSkippedFractionalTz += 1;
        continue;
      }
      const jurisdiction = resolveHolidayJurisdiction({
        country: site.country,
        subdivision: site.subdivision,
        source: site.sourceId,
        region: site.region,
        overrides,
      });
      const groupKey = `${tz}\0${jurisdiction ?? ""}`;
      let entry = groups.get(groupKey);
      if (!entry) {
        entry = { tz, jurisdiction, subjectKeys: [] };
        groups.set(groupKey, entry);
      }
      if (!activeSubjectKeys.has(site.subjectKey)) {
        activeSubjectKeys.add(site.subjectKey);
        entry.subjectKeys.push(site.subjectKey);
      }
    }

    let upserted = 0;
    let deleted = 0;
    const p50 = histogramPercentileKph(sql, 0.5);
    const p25 = histogramPercentileKph(sql, 0.25);

    for (const group of groups.values()) {
      const holidayDates = getHolidayDatesInRange(group.jurisdiction, holidayFromIso, holidayToIso);
      for (let i = 0; i < group.subjectKeys.length; i += batchSize) {
        const batchKeys = group.subjectKeys.slice(i, i + batchSize);
        // Run each batch transaction directly on lockConn so a max: 1 pool
        // never deadlocks waiting for a second connection while lockConn holds
        // the session advisory lock.
        await lockConn`BEGIN`;
        let batchRes: { upserted: number; deleted: number };
        try {
          const [counts] = await lockConn<{ upserted_n: number; deleted_n: number }[]>`
            WITH hours AS (
              SELECT
                l.subject_key,
                l.source_id,
                h.hour_utc,
                h.bins,
                h.counts,
                h.contributor_receipt_ids,
                conditions.flow_receipt_permissions(
                  h.contributor_receipt_ids,
                  h.lineage_complete,
                  ${CONTRIBUTOR_RECEIPT_VERSION}
                ) AS permission_licenses,
                h.lineage_complete,
                (h.hour_utc AT TIME ZONE ${group.tz})::date AS local_date,
                extract(dow FROM (h.hour_utc AT TIME ZONE ${group.tz}))::smallint AS local_dow,
                extract(hour FROM (h.hour_utc AT TIME ZONE ${group.tz}))::smallint AS local_hour,
                power(
                  0.5::double precision,
                  GREATEST(0.0, extract(epoch FROM (${cutoffEndIso}::timestamptz - h.hour_utc)) / 86400.0)
                    / ${halfLifeDays}::double precision
                ) AS recency_w
              FROM conditions.observation_rollup_hourly h
              JOIN conditions.observation_latest l
                ON l.series_id = h.series_id
               AND l.property = 'traffic.speed'
               AND l.component_key IS NULL
              WHERE l.subject_key = ANY(${batchKeys}::text[])
                AND h.hour_utc >= ${cutoffStartIso}::timestamptz
                AND h.hour_utc < ${cutoffEndIso}::timestamptz
                AND ((extract(epoch FROM ((h.hour_utc AT TIME ZONE ${group.tz}) - (h.hour_utc AT TIME ZONE 'UTC'))))::bigint % 3600) = 0
                AND NOT (
                  extract(dow FROM (h.hour_utc AT TIME ZONE ${group.tz}))::smallint BETWEEN 1 AND 5
                  AND (h.hour_utc AT TIME ZONE ${group.tz})::date = ANY(${holidayDates}::date[])
                )
            ),
            lineage AS (
              SELECT
                subject_key,
                local_dow,
                local_hour,
                min(source_id) AS primary_source,
                array_agg(DISTINCT source_id ORDER BY source_id) AS contributing,
                conditions.flow_permission_union(jsonb_agg(to_jsonb(permission_licenses))) AS permission_licenses,
                bool_and(lineage_complete AND permission_licenses IS NOT NULL) AS complete,
                ARRAY(
                  SELECT DISTINCT id
                  FROM jsonb_array_elements_text(
                    jsonb_path_query_array(jsonb_agg(contributor_receipt_ids), '$[*][*]')
                  ) id
                  ORDER BY id
                ) AS receipt_ids
              FROM hours
              GROUP BY subject_key, local_dow, local_hour
            ),
            unrolled AS (
              SELECT
                subject_key,
                local_dow,
                local_hour,
                local_date,
                recency_w,
                u.bin,
                u.cnt
              FROM hours
              CROSS JOIN LATERAL unnest(bins, counts) u(bin, cnt)
              WHERE u.cnt > 0
            ),
            day_mass AS (
              SELECT
                subject_key,
                local_dow,
                local_hour,
                local_date,
                max(recency_w) AS recency_w,
                sum(cnt)::double precision AS day_total
              FROM unrolled
              GROUP BY subject_key, local_dow, local_hour, local_date
              HAVING sum(cnt) > 0
            ),
            day_stats AS (
              SELECT
                subject_key,
                local_dow,
                local_hour,
                count(DISTINCT local_date)::int AS day_count,
                sum(day_total)::int AS sample_count
              FROM day_mass
              GROUP BY subject_key, local_dow, local_hour
              HAVING count(DISTINCT local_date) >= ${minDays}
                 AND sum(day_total)::int >= ${minSamples}
            ),
            weighted_bins AS (
              SELECT
                u.subject_key,
                u.local_dow,
                u.local_hour,
                u.bin,
                sum((u.cnt::double precision / dm.day_total) * dm.recency_w) AS w_c
              FROM unrolled u
              JOIN day_mass dm
                ON dm.subject_key = u.subject_key
               AND dm.local_dow = u.local_dow
               AND dm.local_hour = u.local_hour
               AND dm.local_date = u.local_date
              JOIN day_stats ds
                ON ds.subject_key = u.subject_key
               AND ds.local_dow = u.local_dow
               AND ds.local_hour = u.local_hour
              GROUP BY u.subject_key, u.local_dow, u.local_hour, u.bin
            ),
            cum AS (
              SELECT
                subject_key,
                local_dow,
                local_hour,
                bin,
                sum(w_c) OVER (
                  PARTITION BY subject_key, local_dow, local_hour
                  ORDER BY bin
                  ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW
                ) AS cum_c,
                sum(w_c) OVER (PARTITION BY subject_key, local_dow, local_hour) AS total
              FROM weighted_bins
            ),
            qualified AS (
              SELECT
                c.subject_key,
                c.local_dow AS dow,
                c.local_hour AS tod_hour,
                l.primary_source AS source,
                ${p50} AS speed_p50_kph,
                ${p25} AS speed_p25_kph,
                ds.day_count,
                ds.sample_count,
                l.contributing,
                l.receipt_ids AS contributor_receipt_ids,
                l.complete AS lineage_complete,
                l.permission_licenses
              FROM cum c
              JOIN day_stats ds
                ON ds.subject_key = c.subject_key
               AND ds.local_dow = c.local_dow
               AND ds.local_hour = c.local_hour
              JOIN lineage l
                ON l.subject_key = c.subject_key
               AND l.local_dow = c.local_dow
               AND l.local_hour = c.local_hour
              GROUP BY
                c.subject_key, c.local_dow, c.local_hour,
                l.primary_source, ds.day_count, ds.sample_count,
                l.contributing, l.receipt_ids, l.complete, l.permission_licenses
            ),
            up AS (
              INSERT INTO conditions.sensor_typical_baseline (
                subject_key, dow, tod_hour, source,
                speed_p50_kph, speed_p25_kph, day_count, sample_count,
                holiday_fingerprint, contributing, contributor_receipt_ids,
                lineage_complete, permission_licenses, computed_at
              )
              SELECT
                subject_key, dow, tod_hour, source,
                speed_p50_kph, speed_p25_kph, day_count, sample_count,
                ${fingerprint}, contributing, contributor_receipt_ids,
                lineage_complete, permission_licenses, ${asOfIso}::timestamptz
              FROM qualified
              WHERE speed_p50_kph IS NOT NULL AND speed_p25_kph IS NOT NULL
              ON CONFLICT (subject_key, dow, tod_hour) DO UPDATE SET
                source = EXCLUDED.source,
                speed_p50_kph = EXCLUDED.speed_p50_kph,
                speed_p25_kph = EXCLUDED.speed_p25_kph,
                day_count = EXCLUDED.day_count,
                sample_count = EXCLUDED.sample_count,
                holiday_fingerprint = EXCLUDED.holiday_fingerprint,
                contributing = EXCLUDED.contributing,
                contributor_receipt_ids = EXCLUDED.contributor_receipt_ids,
                lineage_complete = EXCLUDED.lineage_complete,
                permission_licenses = EXCLUDED.permission_licenses,
                computed_at = EXCLUDED.computed_at
              RETURNING subject_key, dow, tod_hour
            ),
            del AS (
              DELETE FROM conditions.sensor_typical_baseline b
              WHERE b.subject_key = ANY(${batchKeys}::text[])
                AND NOT EXISTS (
                  SELECT 1 FROM up
                  WHERE up.subject_key = b.subject_key
                    AND up.dow = b.dow
                    AND up.tod_hour = b.tod_hour
                )
              RETURNING b.subject_key
            )
            SELECT
              (SELECT count(*)::int FROM up) AS upserted_n,
              (SELECT count(*)::int FROM del) AS deleted_n`;

          await lockConn`COMMIT`;
          batchRes = {
            upserted: counts?.upserted_n ?? 0,
            deleted: counts?.deleted_n ?? 0,
          };
        } catch (err) {
          await lockConn`ROLLBACK`.catch(() => {});
          throw err;
        }

        upserted += batchRes.upserted;
        deleted += batchRes.deleted;
      }
    }

    // Prune baseline rows for sites that have vanished from observation_latest
    // or moved into a fractional-hour timezone. Skip pruning when `sites` is
    // empty so a transient empty read cannot wipe all derived baselines.
    const activeList = [...activeSubjectKeys];
    if (sites.length > 0) {
      const pruned =
        activeList.length > 0
          ? await lockConn<{ subject_key: string }[]>`
              DELETE FROM conditions.sensor_typical_baseline b
              WHERE NOT (b.subject_key = ANY(${activeList}::text[]))
              RETURNING b.subject_key`
          : await lockConn<{ subject_key: string }[]>`
              DELETE FROM conditions.sensor_typical_baseline
              RETURNING subject_key`;
      deleted += pruned.length;
    }

    return {
      upserted,
      deleted,
      sitesProcessed: activeList.length,
      sitesSkippedFractionalTz,
    };
  } finally {
    if (lockAcquired) {
      try {
        await lockConn`SELECT pg_advisory_unlock(${TYPICAL_BASELINE_LOCK_KEY})`;
      } catch {
        // Best-effort unlock; PostgreSQL releases session locks on disconnect.
      }
    }
    lockConn.release();
  }
}
