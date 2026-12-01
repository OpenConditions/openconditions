import type postgres from "postgres";

type Sql = postgres.Sql;

export interface BuildSegmentsOptions {
  /** Build only this region's segments. Omit to loop every distinct `osm_road.region` (the weekly job). */
  region?: string;
}

export interface BuildSegmentsResult {
  /** Rows inserted or upserted across every region built by this call. */
  built: number;
  /** Directed downstream adjacency edges built across the active `road_segment` spine. */
  adjacencyEdges: number;
}

/**
 * Rebuilds one region's `road_segment` rows from `osm_road`: scoped DELETE
 * (removes segments for ways this region no longer has) followed by the
 * directed INSERT, wrapped in one transaction so a region is never left
 * half-rebuilt. `ON CONFLICT (segment_id) DO UPDATE` keeps `segment_id`
 * stable across rebuilds — required for a border way that gets rebuilt from
 * an overlapping region, and so a downstream OpenLR encoder can re-encode
 * only the rows whose geometry actually changed.
 */
async function buildRegion(sql: Sql, region: string, now: () => string): Promise<number> {
  return sql.begin(async (tx) => {
    await tx`
      DELETE FROM conditions.road_segment s USING conditions.osm_road r
      WHERE r.way_id = s.way_id AND r.region = ${region}`;

    const rows = await tx`
      INSERT INTO conditions.road_segment
        (segment_id, way_id, dir, geom, highway, ref, length_m, min_zoom, free_flow_kph,
         oneway, start_key, end_key, start_bearing_deg, end_bearing_deg, ref_tokens, computed_at)
      SELECT r.way_id || ':' || d.dir,
             r.way_id, d.dir,
             g.geom,
             r.highway, r.ref, ST_Length(r.geom::geography),
             CASE r.highway
               WHEN 'motorway' THEN 5 WHEN 'trunk' THEN 7 WHEN 'primary' THEN 9
               WHEN 'motorway_link' THEN 10 WHEN 'trunk_link' THEN 10 WHEN 'primary_link' THEN 10
               ELSE 11
             END,
             r.maxspeed_kph,
             r.oneway,
             round(ST_X(ST_StartPoint(g.geom))::numeric, 7)::text || ',' ||
               round(ST_Y(ST_StartPoint(g.geom))::numeric, 7)::text,
             round(ST_X(ST_EndPoint(g.geom))::numeric, 7)::text || ',' ||
               round(ST_Y(ST_EndPoint(g.geom))::numeric, 7)::text,
             CASE WHEN ST_NPoints(g.geom) >= 2 THEN
               COALESCE(
                 degrees(ST_Azimuth(ST_PointN(g.geom, 1), ST_PointN(g.geom, 2))),
                 degrees(ST_Azimuth(ST_StartPoint(g.geom), ST_EndPoint(g.geom)))
               )
             END,
             CASE WHEN ST_NPoints(g.geom) >= 2 THEN
               COALESCE(
                 degrees(ST_Azimuth(ST_PointN(g.geom, ST_NPoints(g.geom) - 1), ST_PointN(g.geom, ST_NPoints(g.geom)))),
                 degrees(ST_Azimuth(ST_StartPoint(g.geom), ST_EndPoint(g.geom)))
               )
             END,
             conditions.ref_tokens(r.ref),
             ${now()}
      FROM conditions.osm_road r
      CROSS JOIN LATERAL (
        SELECT unnest(CASE
          WHEN NOT r.oneway THEN ARRAY['f', 'b']
          WHEN r.oneway_reversed THEN ARRAY['b']
          ELSE ARRAY['f'] END) AS dir
      ) d
      CROSS JOIN LATERAL (
        SELECT CASE WHEN d.dir = 'f' THEN r.geom ELSE ST_Reverse(r.geom) END AS geom
      ) g
      WHERE r.region = ${region}
      ON CONFLICT (segment_id) DO UPDATE SET
        geom = excluded.geom,
        highway = excluded.highway,
        ref = excluded.ref,
        length_m = excluded.length_m,
        min_zoom = excluded.min_zoom,
        free_flow_kph = excluded.free_flow_kph,
        oneway = excluded.oneway,
        start_key = excluded.start_key,
        end_key = excluded.end_key,
        start_bearing_deg = excluded.start_bearing_deg,
        end_bearing_deg = excluded.end_bearing_deg,
        ref_tokens = excluded.ref_tokens,
        computed_at = excluded.computed_at
      RETURNING segment_id`;

    return rows.length;
  });
}

/**
 * Atomically rebuilds `conditions.segment_adjacency` from `road_segment`'s
 * rounded endpoint keys (`start_key`/`end_key`) and local vertex tangents.
 * Excludes self-loops, same-way reverse U-turns, and turns > 60 degrees.
 */
export async function rebuildSegmentAdjacency(sql: Sql): Promise<number> {
  return sql.begin(async (tx) => {
    // Use DELETE rather than TRUNCATE so concurrent MVCC readers (such as the
    // 5-minute anomaly sweep) keep reading the previous snapshot without
    // blocking on an ACCESS EXCLUSIVE lock while the whole-graph join runs.
    await tx`DELETE FROM conditions.segment_adjacency`;
    const rows = await tx`
      INSERT INTO conditions.segment_adjacency
        (from_segment_id, to_segment_id, is_link_transition, bearing_delta_deg, same_ref, same_highway)
      SELECT
        a.segment_id,
        b.segment_id,
        ((right(a.highway, 5) = '_link') <> (right(b.highway, 5) = '_link')),
        delta.deg,
        COALESCE(a.ref_tokens && b.ref_tokens, false),
        (a.highway = b.highway)
      FROM conditions.road_segment a
      JOIN conditions.road_segment b
        ON a.end_key IS NOT NULL
       AND b.start_key = a.end_key
       AND a.segment_id <> b.segment_id
       AND a.way_id <> b.way_id
      CROSS JOIN LATERAL (
        SELECT LEAST(
          abs(a.end_bearing_deg - b.start_bearing_deg),
          360.0 - abs(a.end_bearing_deg - b.start_bearing_deg)
        ) AS deg
      ) delta
      WHERE a.end_bearing_deg IS NOT NULL
        AND b.start_bearing_deg IS NOT NULL
        AND delta.deg <= 60.0
      ON CONFLICT (from_segment_id, to_segment_id) DO NOTHING
      RETURNING from_segment_id`;
    return rows.length;
  });
}

/**
 * Rebuilds `road_segment` from `osm_road`, one region at a time (incremental
 * — at worldwide scale a full-table rebuild is hours of lock/bloat, so this
 * stays proportional to what changed; the weekly job loops regions). After
 * the region(s) are rebuilt, one final orphan sweep removes any segment
 * whose way has vanished from `osm_road` entirely (in every region, not just
 * the one(s) built this call), then atomically rebuilds `segment_adjacency`.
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
    built += await buildRegion(sql, region, now);
  }

  await sql`
    DELETE FROM conditions.road_segment s
    WHERE NOT EXISTS (SELECT 1 FROM conditions.osm_road r WHERE r.way_id = s.way_id)`;

  const adjacencyEdges = await rebuildSegmentAdjacency(sql);

  return { built, adjacencyEdges };
}

export interface AdjacencyBackfillResult {
  segmentsUpdated: number;
  adjacencyEdges: number;
}

/**
 * One-time startup backfill for upgraded databases where `road_segment` rows
 * predate migration `0002_congestion_irregularities` (`start_key IS NULL`,
 * `oneway` defaulted to `false`). Populates `oneway`, endpoint keys, bearings,
 * and `ref_tokens` from `osm_road` and rebuilds `segment_adjacency` so directed
 * anomalies and corridor stitching activate immediately after deploy without
 * waiting for the weekly Monday segment rebuild.
 */
export async function ensureSegmentAdjacencyBackfilled(sql: Sql): Promise<AdjacencyBackfillResult> {
  const [status] = await sql<{ missing_keys: number; total_segments: number; adj_count: number }[]>`
    SELECT
      count(*) FILTER (WHERE start_key IS NULL)::int AS missing_keys,
      count(*)::int AS total_segments,
      (SELECT count(*)::int FROM conditions.segment_adjacency) AS adj_count
    FROM conditions.road_segment`;
  if (!status || status.total_segments === 0) {
    return { segmentsUpdated: 0, adjacencyEdges: 0 };
  }
  if (status.missing_keys === 0 && status.adj_count > 0) {
    return { segmentsUpdated: 0, adjacencyEdges: status.adj_count };
  }

  let segmentsUpdated = 0;
  if (status.missing_keys > 0) {
    const updated = await sql<{ segment_id: string }[]>`
      UPDATE conditions.road_segment s
      SET
        oneway = r.oneway,
        start_key = round(ST_X(ST_StartPoint(s.geom))::numeric, 7)::text || ',' ||
          round(ST_Y(ST_StartPoint(s.geom))::numeric, 7)::text,
        end_key = round(ST_X(ST_EndPoint(s.geom))::numeric, 7)::text || ',' ||
          round(ST_Y(ST_EndPoint(s.geom))::numeric, 7)::text,
        start_bearing_deg = CASE WHEN ST_NPoints(s.geom) >= 2 THEN
          COALESCE(
            degrees(ST_Azimuth(ST_PointN(s.geom, 1), ST_PointN(s.geom, 2))),
            degrees(ST_Azimuth(ST_StartPoint(s.geom), ST_EndPoint(s.geom)))
          )
        END,
        end_bearing_deg = CASE WHEN ST_NPoints(s.geom) >= 2 THEN
          COALESCE(
            degrees(ST_Azimuth(ST_PointN(s.geom, ST_NPoints(s.geom) - 1), ST_PointN(s.geom, ST_NPoints(s.geom)))),
            degrees(ST_Azimuth(ST_StartPoint(s.geom), ST_EndPoint(s.geom)))
          )
        END,
        ref_tokens = conditions.ref_tokens(COALESCE(r.ref, s.ref))
      FROM conditions.osm_road r
      WHERE r.way_id = s.way_id
        AND s.start_key IS NULL
      RETURNING s.segment_id`;
    segmentsUpdated = updated.length;
  }

  const adjacencyEdges =
    segmentsUpdated > 0 || status.adj_count === 0
      ? await rebuildSegmentAdjacency(sql)
      : status.adj_count;
  return { segmentsUpdated, adjacencyEdges };
}
