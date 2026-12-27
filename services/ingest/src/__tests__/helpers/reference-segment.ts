import type postgres from "postgres";

export function referenceSegmentSeeder(sql: postgres.Sql, now: string) {
  return async function seedRefSegment(
    segmentId: string,
    wayId: number,
    dir: "f" | "b",
    ref: string,
    wkt: string,
    freeFlowKph: number | null,
    lengthM = 1000,
  ): Promise<void> {
    await sql`
      INSERT INTO conditions.road_segment
        (segment_id, way_id, dir, geom, highway, ref, length_m, min_zoom, free_flow_kph, computed_at)
      VALUES (${segmentId}, ${wayId}, ${dir},
        ST_SetSRID(ST_GeomFromText(${wkt}), 4326),
        'motorway', ${ref}, ${lengthM}, 5, ${freeFlowKph}, ${now})`;
  };
}
