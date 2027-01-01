import { withheldFrom } from "@openconditions/core";
import { coreLog } from "@openconditions/core/server";
import { fetchOverpass } from "@openconditions/ingest-framework";
import { OSM_OVERPASS_MAXSPEED } from "@openconditions/roads/descriptor";
import { holdDerivation } from "@openconditions/storage";
import type postgres from "postgres";
import type { Approval } from "../acquisition/stored.js";
import type { JobWork } from "../authority/auxiliary.js";
import { WorkSuperseded } from "../authority/permit.js";
import { NoRoom } from "../capacity/guard.js";
import { runAuxiliary } from "../importers/auxiliary.js";
import { importers } from "../importers/installed.js";
import type { ImporterRunner } from "../importers/runner.js";

type Sql = postgres.Sql;

export interface OsmMaxspeedDeps extends Pick<JobWork, "fetchFor" | "commit"> {
  approvals: ReadonlyMap<string, Pick<Approval, "generation" | "epoch">>;
  now: () => string;
  /** Hard cap on sensor lookups per run. Each lookup can try every interpreter in `overpassUrl`. */
  batchCap: number;
  /** Overpass interpreters in fallback order. */
  overpassUrl: readonly string[] | string;
  /** Read the answers; the service's own by default. */
  importers?: ImporterRunner;
}

interface Target {
  subject_key: string;
  source: string;
  epoch: number;
  generation: number;
  lon: number;
  lat: number;
  location_hash: string;
  moved: string | null;
}

/** Sending a site's location discloses source data, and the result is a derivation. */
const ELIGIBLE = `p.review IS NOT NULL AND p.blocked IS NULL AND conditions.source_is_own(p.source_id)
  AND s.pending_removal IS NULL AND NOT (${withheldFrom("s", "share")})
  AND NOT (${withheldFrom("s", "derive")})`;

class TargetEnded extends Error {}

/** Hold the decision and the actual site only through the short reservation or write. */
async function checkTarget(tx: postgres.TransactionSql, t: Target) {
  await tx`SELECT 1 FROM conditions.instance_state FOR SHARE`;
  const [site] = await tx`
    SELECT 1 FROM conditions.observation_latest l
    JOIN conditions.source s ON s.id=l.source_id
    JOIN conditions.source_approval p ON p.source_id=s.id
    WHERE l.source_id=${t.source} AND l.subject_key=${t.subject_key}
      AND p.epoch=${t.epoch} AND p.generation=${t.generation} AND ${tx.unsafe(ELIGIBLE)}
      AND l.property='traffic.speed' AND l.component_key IS NULL
      AND md5((l.template->'location')::text)=${t.location_hash}
      AND l.location_changed_at IS NOT DISTINCT FROM ${t.moved}::timestamptz
      AND ST_X(ST_PointOnSurface(l.geom))=${t.lon} AND ST_Y(ST_PointOnSurface(l.geom))=${t.lat}
    FOR SHARE OF l,s,p`;
  if (!site) throw new TargetEnded();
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

  const selected = sources.flatMap((id) => {
    const approval = deps.approvals.get(id);
    return approval ? [{ id, epoch: approval.epoch, generation: approval.generation }] : [];
  });
  if (!selected.length) return { updated: 0 };
  let targets: Target[];
  try {
    // Sites with a rolled-up speed hour in the last week: raw history keeps
    // only a few days, so a 7-day lookback over it would quietly shrink to
    // that. A line site is located on the line.
    targets = await sql<Target[]>`
      SELECT DISTINCT ON (l.subject_key)
        l.subject_key, l.source_id AS source, p.epoch, p.generation, md5((l.template->'location')::text) AS location_hash,
        l.location_changed_at::text AS moved,
        ST_X(ST_PointOnSurface(l.geom)) AS lon, ST_Y(ST_PointOnSurface(l.geom)) AS lat
      FROM conditions.observation_rollup_hourly h
      JOIN conditions.observation_latest l ON l.series_id = h.series_id
      JOIN conditions.source s ON s.id=l.source_id
      JOIN conditions.source_approval p ON p.source_id=s.id
      JOIN jsonb_to_recordset(${sql.json(selected)}) AS chosen(id text,epoch int,generation int)
        ON chosen.id=p.source_id AND chosen.epoch=p.epoch AND chosen.generation=p.generation
      LEFT JOIN conditions.sensor_baseline b ON b.subject_key = l.subject_key AND b.source = l.source_id
        AND b.dow_bucket=-1 AND b.tod_bucket=-1
        AND (b.method='native' OR (b.location_hash=md5((l.template->'location')::text)
          AND b.location_changed_at IS NOT DISTINCT FROM l.location_changed_at
          AND (b.method='osm_maxspeed' OR b.valid_until>now())))
      WHERE ${sql.unsafe(ELIGIBLE)}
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
      const { buffer } = await fetchOverpass(
        deps.overpassUrl,
        deps.fetchFor((tx) => checkTarget(tx, t)),
        {
          method: "POST",
          headers: { "Content-Type": "text/plain" },
          body: query,
        },
      );
      const [limit] = await runAuxiliary(deps.importers ?? importers(), OSM_OVERPASS_MAXSPEED, {
        body: buffer,
      });
      if (limit === undefined) continue;
      const written = await deps.commit(async (tx) => {
        await holdDerivation(tx);
        await checkTarget(tx, t);
        return tx`
          INSERT INTO conditions.sensor_baseline
            (subject_key, source, dow_bucket, tod_bucket, free_flow_kph, method, sample_count, computed_at,
             location_hash, location_changed_at)
          VALUES (${t.subject_key}, ${t.source}, -1, -1, ${limit.kph}, 'osm_maxspeed', 0, ${deps.now()},
            ${t.location_hash}, ${t.moved}::timestamptz)
          ON CONFLICT (subject_key, dow_bucket, tod_bucket, method)
          DO UPDATE SET free_flow_kph = EXCLUDED.free_flow_kph, computed_at = EXCLUDED.computed_at,
            location_hash=EXCLUDED.location_hash, location_changed_at=EXCLUDED.location_changed_at`;
      });
      updated += written.count;
    } catch (err) {
      if (err instanceof TargetEnded) continue;
      if (err instanceof WorkSuperseded || err instanceof NoRoom) throw err;
      coreLog.warn(`[ingest] osm-maxspeed: site ${t.subject_key} failed:`, err);
    }
  }
  return { updated };
}
