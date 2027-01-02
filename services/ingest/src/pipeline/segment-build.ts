import type postgres from "postgres";
import type { BeforeBatch } from "../capacity/jobs.js";
import { graphIds } from "./graph-batches.js";

type Sql = postgres.Sql;

export interface BuildSegmentsOptions {
  beforeBatch?: BeforeBatch;
  /** Build only this region's segments. Omit to loop every distinct `osm_road.region` (the weekly job). */
  region?: string;
}

export interface BuildSegmentsResult {
  /** Rows inserted or upserted across every region built by this call. */
  built: number;
}

/**
 * Rebuilds one region's `road_segment` rows from `osm_road`: scoped DELETE
 * (removes segments for ways this region no longer has) followed by the
 * directed INSERT, wrapped in one transaction so a region is never left
 * half-rebuilt. `ON CONFLICT (segment_id) DO UPDATE` keeps `segment_id`
 * stable across rebuilds — required for a border way that gets rebuilt from
 * an overlapping region.
 */
async function buildRegion(
  sql: Sql,
  region: string,
  now: () => string,
  beforeBatch?: BeforeBatch,
): Promise<number> {
  return sql.begin(async (tx) => {
    let built = 0;
    const at = now();
    for await (const ids of graphIds(tx, { region }, beforeBatch)) {
      await tx`DELETE FROM conditions.road_segment WHERE way_id = ANY(${ids}::bigint[])`;
      const rows = await tx`
      INSERT INTO conditions.road_segment
        (segment_id, way_id, dir, geom, highway, ref, length_m, min_zoom, free_flow_kph, computed_at)
      SELECT r.way_id || ':' || d.dir,
             r.way_id, d.dir,
             CASE WHEN d.dir = 'f' THEN r.geom ELSE ST_Reverse(r.geom) END,
             r.highway, r.ref, ST_Length(r.geom::geography),
             CASE r.highway
               WHEN 'motorway' THEN 5 WHEN 'trunk' THEN 7 WHEN 'primary' THEN 9
               WHEN 'motorway_link' THEN 10 WHEN 'trunk_link' THEN 10 WHEN 'primary_link' THEN 10
               ELSE 11
             END,
             r.maxspeed_kph, ${at}
      FROM conditions.osm_road r
      CROSS JOIN LATERAL (
        SELECT unnest(CASE
          WHEN NOT r.oneway THEN ARRAY['f', 'b']
          WHEN r.oneway_reversed THEN ARRAY['b']
          ELSE ARRAY['f'] END) AS dir
      ) d
      WHERE r.region = ${region} AND r.way_id = ANY(${ids}::bigint[])
      ON CONFLICT (segment_id) DO UPDATE SET
        geom = excluded.geom,
        highway = excluded.highway,
        ref = excluded.ref,
        length_m = excluded.length_m,
        min_zoom = excluded.min_zoom,
        free_flow_kph = excluded.free_flow_kph,
        computed_at = excluded.computed_at`;
      built += rows.count;
    }
    return built;
  });
}

/**
 * Rebuilds `road_segment` from `osm_road`, one region at a time (incremental
 * — at worldwide scale a full-table rebuild is hours of lock/bloat, so this
 * stays proportional to what changed; the weekly job loops regions). After
 * the region(s) are rebuilt, one final orphan sweep removes any segment
 * whose way has vanished from `osm_road` entirely (in every region, not just
 * the one(s) built this call), so a way deleted upstream doesn't leave a
 * stale segment behind indefinitely.
 */
export async function buildSegments(
  sql: Sql,
  now: () => string,
  opts?: BuildSegmentsOptions,
): Promise<BuildSegmentsResult> {
  let regions: string[];
  if (opts?.region) {
    regions = [opts.region];
  } else {
    const rows = await sql<{ region: string }[]>`SELECT DISTINCT region FROM conditions.osm_road`;
    regions = rows.map((r) => r.region);
  }

  let built = 0;
  for (const region of regions) {
    built += await buildRegion(sql, region, now, opts?.beforeBatch);
  }

  await sql.begin(async (tx) => {
    for await (const ids of graphIds(tx, "orphans", opts?.beforeBatch)) {
      await tx`DELETE FROM conditions.road_segment s WHERE s.segment_id = ANY(${ids}::text[])
        AND NOT EXISTS (SELECT 1 FROM conditions.osm_road r WHERE r.way_id = s.way_id)`;
    }
  });

  return { built };
}
