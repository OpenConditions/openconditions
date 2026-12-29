import type postgres from "postgres";
import { describe, expect, it } from "vitest";
import { useTestSql } from "./helpers/integration-sql.js";

let sql: postgres.Sql;

useTestSql(
  (client) => {
    sql = client;
  },
  { max: 3 },
);

describe("segment_observation + segment_speed schema", () => {
  it("creates segment_observation with a primary key per segment, source and extent and fusion columns", async () => {
    const cols = await sql`SELECT column_name FROM information_schema.columns
      WHERE table_schema='conditions' AND table_name='segment_observation'`;
    expect(cols.map((c) => c.column_name)).toEqual(
      expect.arrayContaining([
        "segment_id",
        "source",
        "source_tier",
        "confidence_score",
        "sample_count",
        "observed_at",
        "expires_at",
      ]),
    );

    const pk = await sql`
      SELECT kcu.column_name
      FROM information_schema.table_constraints tc
      JOIN information_schema.key_column_usage kcu
        ON tc.constraint_name = kcu.constraint_name AND tc.table_schema = kcu.table_schema
      WHERE tc.table_schema = 'conditions'
        AND tc.table_name = 'segment_observation'
        AND tc.constraint_type = 'PRIMARY KEY'
      ORDER BY kcu.ordinal_position`;
    expect(pk.map((r) => r.column_name)).toEqual([
      "segment_id",
      "source",
      "from_fraction",
      "to_fraction",
    ]);

    const idx =
      await sql`SELECT indexname FROM pg_indexes WHERE schemaname='conditions' AND tablename='segment_observation'`;
    // The primary key leads with segment_id, so it serves reads by segment.
    expect(idx).toHaveLength(1);
  }, 30_000);

  it("creates segment_speed with the fused/propagated surface columns", async () => {
    const cols = await sql`SELECT column_name FROM information_schema.columns
      WHERE table_schema='conditions' AND table_name='segment_speed'`;
    expect(cols.map((c) => c.column_name)).toEqual(
      expect.arrayContaining([
        "segment_id",
        "current_kph",
        "free_flow_kph",
        "speed_ratio",
        "los",
        "confidence",
        "source_tier",
        "contributing",
        "is_estimated",
        "observed_at",
        "updated_at",
      ]),
    );

    const idx =
      await sql`SELECT indexname FROM pg_indexes WHERE schemaname='conditions' AND tablename='segment_speed'`;
    // Nothing reads segment speeds by level of service.
    expect(idx.map((i) => i.indexname)).toEqual(["segment_speed_pkey"]);
  }, 30_000);

  it("round-trips a segment_observation row feeding a segment_speed row (contributing text[])", async () => {
    await sql`
      INSERT INTO conditions.road_segment
        (segment_id, way_id, dir, geom, highway, length_m, min_zoom, computed_at)
      VALUES ('999:f', 999, 'f',
        ST_SetSRID(ST_GeomFromGeoJSON('{"type":"LineString","coordinates":[[24.9,60.2],[24.91,60.21]]}'), 4326),
        'primary', 500.0, 9, now())`;

    await sql`
      INSERT INTO conditions.segment_observation
        (from_fraction, to_fraction, segment_id, source, source_tier, current_kph, free_flow_kph, speed_ratio, los, confidence_score, sample_count, observed_at, expires_at)
      VALUES (0, 1, '999:f', 'fi', 'sensor', 80.0, 100.0, 0.8, 'heavy', 0.9, NULL, now(), now() + interval '10 minutes')`;

    const obs = await sql<{ segment_id: string; source: string }[]>`
      SELECT segment_id, source FROM conditions.segment_observation WHERE segment_id = '999:f'`;
    expect(obs).toHaveLength(1);

    await sql`
      INSERT INTO conditions.segment_speed
        (from_fraction, to_fraction, segment_id, current_kph, free_flow_kph, speed_ratio, los, confidence, source_tier, contributing, is_estimated, observed_at, updated_at)
      VALUES (0, 1, '999:f', 80.0, 100.0, 0.8, 'heavy', 'measured', 'sensor', ARRAY['fi'], false, now(), now())`;

    const speed = await sql<{ segment_id: string; contributing: string[] }[]>`
      SELECT segment_id, contributing FROM conditions.segment_speed WHERE segment_id = '999:f'`;
    expect(speed[0]!.contributing).toEqual(["fi"]);
  }, 30_000);
});

it("requires explicit directed bounds and rejects reversed or out-of-range intervals", async () => {
  const bounds = await sql`SELECT column_default,is_nullable FROM information_schema.columns
    WHERE table_schema='conditions' AND table_name IN ('sensor_segment','segment_observation','segment_speed')
    AND column_name IN ('from_fraction','to_fraction')`;
  expect(bounds).toEqual(Array(6).fill({ column_default: null, is_nullable: "NO" }));
  for (const [from, to] of [
    [-0.1, 0.2],
    [0.8, 0.7],
    [0.8, 1.1],
  ] as const) {
    await expect(sql`INSERT INTO conditions.sensor_segment
      (subject_key,segment_id,location_hash,offset_m,matched_at,from_fraction,to_fraction)
      VALUES ('site','1:f','hash',0,now(),${from},${to})`).rejects.toMatchObject({ code: "23514" });
  }
});
