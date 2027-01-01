import { syncSources } from "@openconditions/storage";
import { createTestDatabase, type TestDatabase } from "@openconditions/test-database";
import type postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { mvtProperties } from "./helpers/mvt-properties.js";
import { speedsOfNow } from "./helpers/speeds-of-now.js";

let db: TestDatabase;
let sql: postgres.Sql;

const NOW = "2026-01-01T00:00:00.000Z";

// A single segment near Utrecht, NL: lon 5.1, lat 52.1.
const SEGMENT_ID = "500:f";
const SEGMENT_WKT = "LINESTRING(5.1 52.1, 5.11 52.1)";

// z=8 tile covering lon/lat 5.1/52.1 (computed via the standard slippy-map
// formula), well above the segment's min_zoom of 5 so the LOD filter passes.
const COVERING_Z = 8;
const COVERING_X = 131;
const COVERING_Y = 84;

// A tile far from the seeded segment (mid-Pacific, lon -170/lat 0) at the
// same zoom -- must produce an empty MVT.
const FAR_Z = 8;
const FAR_X = 7;
const FAR_Y = 128;

// A second, isolated segment (lon 10.0, lat 45.0) with NO segment_speed row,
// alone in its own tile -- no co-located segment-with-speed to mask an
// accidental INNER JOIN. z10 (540,368) covers only this segment.
const NOSPEED_SEGMENT_ID = "600:f";
const NOSPEED_WKT = "LINESTRING(10.0 45.0, 10.01 45.0)";
const NOSPEED_Z = 10;
const NOSPEED_X = 540;
const NOSPEED_Y = 368;

beforeAll(async () => {
  db = await createTestDatabase({ pool: { max: 3 } });
  sql = db.sql;
  await syncSources(sql, []);

  await sql`
    INSERT INTO conditions.road_segment
      (segment_id, way_id, dir, geom, highway, length_m, min_zoom, free_flow_kph, computed_at)
    VALUES (${SEGMENT_ID}, 500, 'f',
      ST_SetSRID(ST_GeomFromText(${SEGMENT_WKT}), 4326),
      'motorway', 1000, 5, 100, ${NOW})`;
  await sql`
    INSERT INTO conditions.segment_speed
      (from_fraction, to_fraction, segment_id, current_kph, free_flow_kph, speed_ratio, los, confidence, source_tier, contributing, is_estimated, observed_at)
    VALUES (0, 1, ${SEGMENT_ID}, 50, 100, 0.5, 'heavy', 'measured', 'sensor', ARRAY['test-source'], false, ${NOW})`;
  await sql`UPDATE conditions.segment_speed SET permission_licenses=ARRAY['CC0-1.0']`;
  await speedsOfNow(sql);
});

afterAll(async () => {
  await db?.close();
}, 30_000);

describe("conditions.segment_flow", () => {
  it("renders a non-empty MVT for a tile covering a segment with a fused speed row, joining segment_speed attributes in", async () => {
    const [row] = await sql<{ mvt: Buffer }[]>`
      SELECT conditions.segment_flow(${COVERING_Z}, ${COVERING_X}, ${COVERING_Y}, '{}'::json) AS mvt`;
    expect(row!.mvt.length).toBeGreaterThan(0);
    expect(mvtProperties(row!.mvt)).toContainEqual(
      expect.objectContaining({ segment_id: SEGMENT_ID, current_kph: 50 }),
    );
  }, 30_000);

  it("keeps the road and leaves out its speed once no refresh has completed for a while", async () => {
    const speedsAfter = async (minutes: number) => {
      await sql`UPDATE conditions.segment_speed_publication
                   SET published_at = now() - make_interval(mins => ${minutes})`;
      const [row] = await sql<{ mvt: Buffer }[]>`
        SELECT conditions.segment_flow(${COVERING_Z}, ${COVERING_X}, ${COVERING_Y}, '{}'::json) AS mvt`;
      return mvtProperties(row!.mvt).map((p) => [p["segment_id"], p["current_kph"]]);
    };
    try {
      expect(await speedsAfter(14)).toEqual([[SEGMENT_ID, 50]]);
      expect(await speedsAfter(16)).toEqual([[SEGMENT_ID, undefined]]);
    } finally {
      await speedsOfNow(sql);
    }
  }, 30_000);

  it("renders an empty MVT for a tile far from any segment", async () => {
    const rows = await sql<{ len: number }[]>`
      SELECT length(conditions.segment_flow(${FAR_Z}, ${FAR_X}, ${FAR_Y}, '{}'::json)) AS len`;
    expect(rows[0]!.len).toBe(0);
  }, 30_000);

  it("renders a segment with NO segment_speed row (proves LEFT JOIN, not INNER): its tile contains only that speed-less segment and must still be non-empty", async () => {
    await sql`
      INSERT INTO conditions.road_segment
        (segment_id, way_id, dir, geom, highway, length_m, min_zoom, free_flow_kph, computed_at)
      VALUES (${NOSPEED_SEGMENT_ID}, 600, 'f',
        ST_SetSRID(ST_GeomFromText(${NOSPEED_WKT}), 4326),
        'motorway', 1000, 5, 100, ${NOW})`;

    // Guard the premise: this tile must contain the speed-less segment and no
    // segment that has a segment_speed row -- otherwise an INNER JOIN could
    // still yield a non-empty tile and the test would not be diagnostic.
    const [tileCounts] = await sql<{ with_speed: number; without_speed: number }[]>`
      SELECT
        count(*) FILTER (WHERE sp.segment_id IS NOT NULL)::int AS with_speed,
        count(*) FILTER (WHERE sp.segment_id IS NULL)::int AS without_speed
      FROM conditions.road_segment s
      LEFT JOIN conditions.segment_speed sp USING (segment_id)
      WHERE s.geom && ST_Transform(ST_TileEnvelope(${NOSPEED_Z}, ${NOSPEED_X}, ${NOSPEED_Y}), 4326)`;
    expect(tileCounts?.with_speed).toBe(0);
    expect(tileCounts?.without_speed).toBe(1);

    const rows = await sql<{ len: number }[]>`
      SELECT length(conditions.segment_flow(${NOSPEED_Z}, ${NOSPEED_X}, ${NOSPEED_Y}, '{}'::json)) AS len`;
    expect(rows[0]!.len).toBeGreaterThan(0);
  }, 30_000);
});

it("clips the actual tile to the measured part of a long way", async () => {
  await sql`INSERT INTO conditions.road_segment
    (segment_id,way_id,dir,geom,highway,length_m,min_zoom,computed_at)
    VALUES ('88:f',88,'f',ST_GeomFromText('LINESTRING(4.0 52.1,5.1 52.1)',4326),'primary',76000,5,${NOW})`;
  await sql`INSERT INTO conditions.segment_speed
    (segment_id,current_kph,los,confidence,from_fraction,to_fraction,permission_licenses)
    VALUES ('88:f',15,'queuing','measured',0.8,1,ARRAY['CC0-1.0'])`;
  await speedsOfNow(sql);
  const at = async (lon: number) => {
    const [row] = await sql`SELECT conditions.segment_flow(12,
       floor((${lon}::float8+180)/360*4096)::int,
       floor((1-asinh(tan(radians(52.1)))/pi())/2*4096)::int, '{}'::json) AS tile`;
    return mvtProperties(row!.tile).filter((f) => f["segment_id"] === "88:f");
  };
  expect(await at(4.15)).toEqual([]);
  expect(await at(5)).toEqual([
    expect.objectContaining({ from_fraction: 0.8, to_fraction: 1, current_kph: 15 }),
  ]);
});
