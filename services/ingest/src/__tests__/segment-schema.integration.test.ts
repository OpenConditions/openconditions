import { createTestDatabase, type TestDatabase } from "@openconditions/test-database";
import type postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

let db: TestDatabase;
let sql: postgres.Sql;

beforeAll(async () => {
  db = await createTestDatabase({ pool: { max: 3 } });
  sql = db.sql;
});

afterAll(async () => {
  await db?.close();
}, 30_000);

function primaryKey(table: string) {
  return sql<{ column_name: string; data_type: string }[]>`
    SELECT k.column_name, c.data_type
    FROM information_schema.table_constraints t
    JOIN information_schema.key_column_usage k
      USING (table_schema, table_name, constraint_name)
    JOIN information_schema.columns c
      USING (table_schema, table_name, column_name)
    WHERE t.table_schema = 'conditions' AND t.table_name = ${table}
      AND t.constraint_type = 'PRIMARY KEY'
    ORDER BY k.ordinal_position`;
}

describe("segment schema", () => {
  it("creates the segment spine tables with a directed PK", async () => {
    expect(await primaryKey("road_segment")).toEqual([
      { column_name: "segment_id", data_type: "text" },
    ]);
    const cols = await sql`SELECT column_name FROM information_schema.columns
      WHERE table_schema='conditions' AND table_name='road_segment'`;
    expect(cols.map((c) => c.column_name)).toEqual(
      expect.arrayContaining([
        "segment_id",
        "way_id",
        "dir",
        "geom",
        "highway",
        "min_zoom",
        "free_flow_kph",
      ]),
    );
    const idx =
      await sql`SELECT indexname FROM pg_indexes WHERE schemaname='conditions' AND tablename='road_segment'`;
    expect(idx.map((i) => i.indexname)).toContain("road_segment_geom_idx");
  }, 30_000);

  it("creates osm_road with a bigint primary key", async () => {
    expect(await primaryKey("osm_road")).toEqual([{ column_name: "way_id", data_type: "bigint" }]);
    await sql`
      INSERT INTO conditions.osm_road (way_id, geom, highway, oneway, region, imported_at)
      VALUES (4294967297, ST_SetSRID(ST_GeomFromGeoJSON('{"type":"LineString","coordinates":[[24.9,60.2],[24.91,60.21]]}'), 4326),
        'primary', true, 'fi', now())`;
    const rows = await sql<
      { way_id: string }[]
    >`SELECT way_id::text FROM conditions.osm_road WHERE way_id = 4294967297`;
    expect(rows).toEqual([{ way_id: "4294967297" }]);
  }, 30_000);

  it("binds a sensor to a segment via sensor_segment", async () => {
    await sql`
      INSERT INTO conditions.road_segment
        (segment_id, way_id, dir, geom, highway, length_m, min_zoom, computed_at)
      VALUES ('12345:f', 12345, 'f',
        ST_SetSRID(ST_GeomFromGeoJSON('{"type":"LineString","coordinates":[[24.9,60.2],[24.91,60.21]]}'), 4326),
        'primary', 650.0, 9, now())`;
    await sql`
      INSERT INTO conditions.sensor_segment (subject_key, segment_id, fraction, offset_m, matched_at)
      VALUES ('feature:oc:feature:fi:1', '12345:f', 0.5, 3.2, now())`;
    const rows = await sql<{ segment_id: string }[]>`
      SELECT segment_id FROM conditions.sensor_segment WHERE subject_key = 'feature:oc:feature:fi:1'`;
    expect(rows[0]!.segment_id).toBe("12345:f");
  }, 30_000);
});
