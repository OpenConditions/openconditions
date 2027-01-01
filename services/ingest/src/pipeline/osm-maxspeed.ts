import { coreLog } from "@openconditions/core/server";
import { fetchOverpass } from "@openconditions/ingest-framework";
import { OSM_OVERPASS_MAXSPEED } from "@openconditions/roads/descriptor";
import { holdDerivation } from "@openconditions/storage";
import type postgres from "postgres";
import type { JobWork } from "../authority/auxiliary.js";
import { WorkSuperseded } from "../authority/permit.js";
import { NoRoom } from "../capacity/guard.js";
import { runAuxiliary } from "../importers/auxiliary.js";
import { importers } from "../importers/installed.js";
import type { ImporterRunner } from "../importers/runner.js";

type Sql = postgres.Sql;

export interface OsmMaxspeedDeps extends Pick<JobWork, "fetch" | "commit"> {
  now: () => string;
  /** Hard cap on sensor lookups per run. Each lookup can try every interpreter in `overpassUrl`. */
  batchCap: number;
  /** Overpass interpreters in fallback order. */
  overpassUrl: readonly string[] | string;
  /** Read the answers; the service's own by default. */
  importers?: ImporterRunner;
}

/**
 * Day-one free-flow proxy, for an operator who asked for it: for a bounded batch
 * of the measurement sites of `sources` with speed
 * history in the last 7 days that have NO baseline of any method, query
 * Overpass for the nearest highway way's maxspeed at the site and upsert it as
 * a per-site overall osm_maxspeed baseline. Bounded (batchCap), egress-guarded (caller's
 * fetch), rate-limited by the batch cap, and tolerant of Overpass errors: it only
 * throws when its own authority ended. Runs after deriveBaselines so native/derived always win.
 */
export async function resolveOsmMaxspeed(
  sql: Sql,
  sources: readonly string[],
  deps: OsmMaxspeedDeps,
): Promise<{ updated: number }> {
  if (sources.length === 0) return { updated: 0 };

  let targets: {
    subject_key: string;
    source: string;
    lon: number;
    lat: number;
    location_hash: string;
    moved: string | null;
  }[];
  try {
    // Sites with a rolled-up speed hour in the last week: raw history keeps
    // only a few days, so a 7-day lookback over it would quietly shrink to
    // that. A line site is located on the line.
    targets = await sql`
      SELECT DISTINCT ON (l.subject_key)
        l.subject_key, l.source_id AS source, md5((l.template->'location')::text) AS location_hash,
        l.location_changed_at::text AS moved,
        ST_X(ST_PointOnSurface(l.geom)) AS lon, ST_Y(ST_PointOnSurface(l.geom)) AS lat
      FROM conditions.observation_rollup_hourly h
      JOIN conditions.observation_latest l ON l.series_id = h.series_id
      LEFT JOIN conditions.sensor_baseline b ON b.subject_key = l.subject_key AND b.source = l.source_id
        AND b.dow_bucket=-1 AND b.tod_bucket=-1
        AND (b.method='native' OR (b.location_hash=md5((l.template->'location')::text)
          AND b.location_changed_at IS NOT DISTINCT FROM l.location_changed_at
          AND (b.method='osm_maxspeed' OR b.valid_until>now())))
      WHERE l.source_id = ANY(${[...sources]}::text[])
        AND l.property = 'traffic.speed' AND l.component_key IS NULL AND l.geom IS NOT NULL
        AND (l.location_changed_at IS NULL OR h.hour_utc >= l.location_changed_at)
        AND h.hour_utc >= now() - make_interval(days => 7) AND b.subject_key IS NULL
      ORDER BY l.subject_key, h.hour_utc DESC
      LIMIT ${deps.batchCap}`;
  } catch (err) {
    coreLog.warn("[ingest] osm-maxspeed: target query failed:", err);
    return { updated: 0 };
  }

  let updated = 0;
  for (const t of targets) {
    try {
      const query = `[out:json][timeout:25];way(around:30,${t.lat},${t.lon})[highway][maxspeed];out tags 1;`;
      const { buffer } = await fetchOverpass(deps.overpassUrl, deps.fetch, {
        method: "POST",
        headers: { "Content-Type": "text/plain" },
        body: query,
      });
      const [limit] = await runAuxiliary(deps.importers ?? importers(), OSM_OVERPASS_MAXSPEED, {
        body: buffer,
      });
      if (limit === undefined) continue;
      const written = await deps.commit(async (tx) => {
        await holdDerivation(tx);
        // The site may have gone or moved while OpenStreetMap was asked.
        return tx`
          INSERT INTO conditions.sensor_baseline
            (subject_key, source, dow_bucket, tod_bucket, free_flow_kph, method, sample_count, computed_at,
             location_hash, location_changed_at)
          SELECT ${t.subject_key}, ${t.source}, -1, -1, ${limit.kph}, 'osm_maxspeed', 0, ${deps.now()},
            ${t.location_hash}, ${t.moved}::timestamptz
           WHERE EXISTS (SELECT 1 FROM conditions.observation_latest
                          WHERE subject_key = ${t.subject_key} AND source_id = ${t.source}
                            AND property='traffic.speed' AND component_key IS NULL
                            AND md5((template->'location')::text)=${t.location_hash}
                            AND location_changed_at IS NOT DISTINCT FROM ${t.moved}::timestamptz)
          ON CONFLICT (subject_key, dow_bucket, tod_bucket, method)
          DO UPDATE SET free_flow_kph = EXCLUDED.free_flow_kph, computed_at = EXCLUDED.computed_at,
            location_hash=EXCLUDED.location_hash, location_changed_at=EXCLUDED.location_changed_at`;
      });
      updated += written.count;
    } catch (err) {
      if (err instanceof WorkSuperseded || err instanceof NoRoom) throw err;
      coreLog.warn(`[ingest] osm-maxspeed: site ${t.subject_key} failed:`, err);
    }
  }
  return { updated };
}
