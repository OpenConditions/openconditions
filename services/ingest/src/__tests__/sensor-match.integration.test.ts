import type postgres from "postgres";
import { describe, expect, it } from "vitest";
import { writeSensorObservations } from "../pipeline/segment-speed.js";
import { matchSensors } from "../pipeline/sensor-match.js";
import {
  type SiteReading,
  siteKey,
  writeSiteFeature,
  writeSiteReadings,
} from "./helpers/flow-series.js";
import { useTestSql } from "./helpers/integration-sql.js";

let sql: postgres.Sql;

const NOW = "2026-01-01T00:00:00.000Z";

// A short A12 motorway segment running due east along lat 52.0.
const SEGMENT_WKT = "LINESTRING(5.0 52.0, 5.1 52.0)";

async function seedSegment(segmentId: string, wayId: number, wkt: string): Promise<void> {
  await sql`
    INSERT INTO conditions.road_segment
      (segment_id, way_id, dir, geom, highway, ref, length_m, min_zoom, free_flow_kph, computed_at)
    VALUES (${segmentId}, ${wayId}, 'f', ST_SetSRID(ST_GeomFromText(${wkt}), 4326), 'motorway', 'A12',
      8000, 5, 120, ${NOW})`;
}

const SRC = "test-src";
const at = NOW;

/** A site's speed reading at `geometry`, as a flow poll writes it. */
async function seedSite(site: string, geometry: SiteReading["geometry"], source = SRC) {
  await writeSiteReadings(sql, source, [{ site, geometry, at, speed: 80 }], NOW);
}

const point = (lon: number, lat: number) => ({ type: "Point" as const, coordinates: [lon, lat] });

useTestSql(
  (client) => {
    sql = client;
  },
  { max: 3 },
);

describe("matchSensors", () => {
  it("matches nearby points and continuous lines, withholding distant and disjoint sites", async () => {
    await seedSegment("111:f", 111, SEGMENT_WKT);

    // ~11 m north of the segment (0.0001 deg lat), at the segment's midpoint longitude.
    await seedSite("near", point(5.05, 52.0001));
    // ~200 m north of the segment — well past the 35 m offset gate.
    await seedSite("far", point(5.05, 52.0018));

    const first = await matchSensors(sql, () => NOW);
    expect(first.matched).toBe(1);

    const nearRow = await sql<
      { segment_id: string; from_fraction: number; to_fraction: number; offset_m: number }[]
    >`
      SELECT segment_id, from_fraction,to_fraction, offset_m FROM conditions.sensor_segment
       WHERE subject_key = ${siteKey(SRC, "near")}`;
    expect(nearRow).toHaveLength(1);
    expect(nearRow[0]).toMatchObject({ segment_id: "111:f" });
    expect(Number(nearRow[0]!.offset_m)).toBeLessThan(35);
    expect(Number(nearRow[0]!.from_fraction)).toBeGreaterThan(0);
    expect(Number(nearRow[0]!.from_fraction)).toBeLessThan(1);

    const farRow = await sql`SELECT 1 FROM conditions.sensor_segment
      WHERE subject_key = ${siteKey(SRC, "far")}`;
    expect(farRow).toHaveLength(0);

    await seedSite("line", {
      type: "LineString",
      coordinates: [
        [5.02, 52.0001],
        [5.08, 52.0001],
      ],
    });
    await seedSite("multi", {
      type: "MultiLineString",
      coordinates: [
        [
          [5.03, 52.0001],
          [5.07, 52.0001],
        ],
        [
          [5.5, 52.5],
          [5.6, 52.5],
        ],
      ],
    });

    const second = await matchSensors(sql, () => NOW);
    expect(second.matched).toBe(2);

    const lineRows = await sql<
      {
        subject_key: string;
        segment_id: string;
        from_fraction: number;
        to_fraction: number;
        offset_m: number;
      }[]
    >`
      SELECT subject_key, segment_id, from_fraction,to_fraction, offset_m FROM conditions.sensor_segment
       WHERE subject_key IN (${siteKey(SRC, "line")}, ${siteKey(SRC, "multi")})
       ORDER BY subject_key`;
    expect(lineRows).toMatchObject([{ subject_key: siteKey(SRC, "line"), segment_id: "111:f" }]);
    expect(lineRows[0]).toMatchObject({
      from_fraction: expect.closeTo(0.2),
      to_fraction: expect.closeTo(0.8),
    });
    expect(lineRows.every((r) => Number(r.offset_m) < 35)).toBe(true);
  }, 30_000);

  it("snaps a site naming its road to that road, not a nearer parallel one", async () => {
    // The A12 along lat 52.0, and a parallel N 11 ~28 m north of it.
    await seedSegment("444:f", 444, "LINESTRING(8.0 52.0, 8.1 52.0)");
    await sql`
      INSERT INTO conditions.road_segment
        (segment_id, way_id, dir, geom, highway, ref, length_m, min_zoom, free_flow_kph, computed_at)
      VALUES ('445:f', 445, 'f', ST_SetSRID(ST_GeomFromText('LINESTRING(8.0 52.00025, 8.1 52.00025)'), 4326),
        'primary', 'N 11', 8000, 5, 80, ${NOW})`;
    // Each site lies ~22 m from the A12 and ~6 m from the N 11.
    const spot = point(8.05, 52.0002);
    for (const [site, roads] of [
      ["on-a12", [{ ref: "A 12" }]],
      ["on-other", [{ ref: "A 3" }]],
      ["unnamed", []],
    ] as const) {
      await seedSite(site, spot);
      if (roads.length > 0) await writeSiteFeature(sql, SRC, site, spot, roads, NOW);
    }
    await matchSensors(sql, () => NOW);
    const rows = await sql<{ subject_key: string; segment_id: string }[]>`
      SELECT subject_key, segment_id FROM conditions.sensor_segment
       WHERE segment_id IN ('444:f', '445:f') ORDER BY subject_key`;
    // A site naming a road neither segment carries snaps to neither.
    expect(rows).toEqual([
      { subject_key: siteKey(SRC, "on-a12"), segment_id: "444:f" },
      { subject_key: siteKey(SRC, "unnamed"), segment_id: "445:f" },
    ]);
  }, 30_000);

  it("snaps a site that states only a level of service", async () => {
    await seedSegment("333:f", 333, "LINESTRING(7.0 52.0, 7.1 52.0)");
    await writeSiteReadings(
      sql,
      SRC,
      [{ site: "los-only", geometry: point(7.05, 52.0001), at, los: "queuing" }],
      NOW,
    );
    await matchSensors(sql, () => NOW);
    const rows = await sql`SELECT subject_key FROM conditions.sensor_segment
      WHERE segment_id = '333:f'`;
    expect(rows).toEqual([{ subject_key: siteKey(SRC, "los-only") }]);
  }, 30_000);

  it("snaps only the site-level speed series of flow sources", async () => {
    await seedSegment("222:f", 222, "LINESTRING(6.0 52.0, 6.1 52.0)");
    // A lane channel of a site, beside the site's own series.
    await writeSiteReadings(
      sql,
      SRC,
      [{ site: "lanes", geometry: point(6.05, 52.0001), at, speed: 70, componentKey: "1" }],
      NOW,
    );
    // A source the catalogue does not list as a flow feed.
    await writeSiteReadings(
      sql,
      "not-a-flow-feed",
      [{ site: "x", geometry: point(6.05, 52.0001), at, speed: 70 }],
      NOW,
      { catalogued: false },
    );
    // A flow feed of another domain: its sites are not road sensors.
    await writeSiteReadings(
      sql,
      "other-domain-flow",
      [{ site: "y", geometry: point(6.05, 52.0001), at, speed: 70 }],
      NOW,
      { domain: "waterways" },
    );
    await matchSensors(sql, () => NOW);
    const rows = await sql`SELECT subject_key FROM conditions.sensor_segment
      WHERE segment_id = '222:f'`;
    expect(rows).toEqual([]);
  }, 30_000);

  it("uses the directed local tangent and clears obsolete matches instead of breaking ties by id", async () => {
    await seedSegment("500:f", 500, "LINESTRING(9 52,9.01 52,9.01 52.01)");
    const geometry = point(9.01001, 52.008);
    const readings: SiteReading[] = [
      {
        site: "north",
        direction: { basis: "bearing", value: "unknown", bearingDeg: 359 },
        geometry,
        at,
        speed: 70,
      },
      {
        site: "south",
        direction: { basis: "compass", value: "unknown", compass: "S" },
        geometry,
        at,
        speed: 30,
      },
      { site: "neither", geometry, at, speed: 60 },
      { site: "both", direction: { basis: "text", value: "both" }, geometry, at, speed: 50 },
      {
        site: "axis",
        direction: { basis: "road_reference", value: "negative" },
        geometry,
        at,
        speed: 40,
      },
      {
        site: "across",
        direction: { basis: "compass", value: "unknown", compass: "E" },
        geometry,
        at,
        speed: 20,
      },
    ];
    await writeSiteReadings(sql, SRC, readings, NOW);
    await matchSensors(sql, () => NOW);
    await writeSensorObservations(sql, () => NOW);
    const bindings = () =>
      sql`SELECT subject_key,segment_id FROM conditions.sensor_segment WHERE segment_id LIKE '500:%' ORDER BY subject_key`;
    expect(await bindings()).toEqual(
      ["neither", "north"].map((site) => ({
        subject_key: siteKey(SRC, site),
        segment_id: "500:f",
      })),
    );
    await sql`INSERT INTO conditions.segment_observation
      (from_fraction, to_fraction, segment_id,source,source_tier,current_kph,los,confidence_score,observed_at)
      VALUES (0, 1, '500:f','other','sensor',48,'heavy',0.9,${NOW})`;
    await seedSegment("500:b", 500, "LINESTRING(9.01 52.01,9.01 52,9 52)");
    await sql`UPDATE conditions.road_segment SET dir='b' WHERE segment_id='500:b'`;
    await matchSensors(sql, () => NOW);
    expect(await bindings()).toEqual([
      { subject_key: siteKey(SRC, "north"), segment_id: "500:f" },
      { subject_key: siteKey(SRC, "south"), segment_id: "500:b" },
    ]);
    expect(
      await sql`SELECT source FROM conditions.segment_observation WHERE segment_id='500:f'`,
    ).toEqual([{ source: "other" }]);
    await writeSensorObservations(sql, () => NOW);
    expect(
      await sql`SELECT segment_id,current_kph,sample_count FROM conditions.segment_observation WHERE segment_id LIKE '500:%' AND source=${SRC} ORDER BY segment_id`,
    ).toEqual([
      { segment_id: "500:b", current_kph: 30, sample_count: 1 },
      { segment_id: "500:f", current_kph: 70, sample_count: 1 },
    ]);
  }, 30000);

  it("finds a named carriageway behind six closer roads and refuses competing parallel matches", async () => {
    for (let i = 0; i < 8; i++) {
      const lat = 52 + i * 0.00004;
      await seedSegment(`parallel-${i}`, 600 + i, `LINESTRING(10 ${lat},10.01 ${lat})`);
    }
    await sql`UPDATE conditions.road_segment SET ref=CASE WHEN way_id=600 THEN NULL WHEN way_id>=606 THEN 'E 30; A-12' ELSE 'N11' END,
      highway=CASE WHEN way_id=606 THEN 'motorway_link' ELSE 'motorway' END WHERE segment_id LIKE 'parallel-%'`;
    const geometry = point(10.005, 52);
    await writeSiteReadings(
      sql,
      SRC,
      [
        {
          site: "through",
          geometry,
          at,
          speed: 100,
          roads: [{ ref: "a 12", carriageway: "main" }],
        },
        { site: "off", geometry, at, speed: 55, roads: [{ ref: "A12", carriageway: "exit" }] },
        { site: "tie", geometry, at, speed: 40, roads: [{ ref: "e30" }] },
      ],
      NOW,
    );
    await matchSensors(sql, () => NOW);
    expect(
      await sql`SELECT subject_key,segment_id FROM conditions.sensor_segment WHERE segment_id LIKE 'parallel-%' ORDER BY subject_key`,
    ).toEqual([
      { subject_key: siteKey(SRC, "off"), segment_id: "parallel-6" },
      { subject_key: siteKey(SRC, "through"), segment_id: "parallel-7" },
    ]);
  }, 30000);

  it("matches the complete directed extent, counting a site's speed and LOS once per traversed segment", async () => {
    for (const [id, x, y] of [
      [700, 11, 11.01],
      [701, 11.01, 11.02],
    ] as const) {
      await seedSegment(`${id}:f`, id, `LINESTRING(${x} 52,${y} 52)`);
      await seedSegment(`${id}:b`, id, `LINESTRING(${y} 52,${x} 52)`);
    }
    await sql`UPDATE conditions.road_segment SET dir='b' WHERE segment_id IN ('700:b','701:b')`;
    await seedSegment("702:f", 702, "LINESTRING(11.01 51.999,11.01 52.001)");
    const geometry: SiteReading["geometry"] = {
      type: "MultiLineString",
      coordinates: [
        [
          [11.005, 52],
          [11.01, 52],
        ],
        [
          [11.01, 52],
          [11.015, 52],
        ],
      ],
    };
    const direction = { basis: "geometry", value: "negative" } as const;
    await writeSiteReadings(
      sql,
      SRC,
      [
        { site: "link", geometry, direction, at, speed: 25, los: "queuing" },
        { site: "unsigned", geometry, at, speed: 80 },
        {
          site: "detour",
          geometry: {
            type: "LineString",
            coordinates: [
              [11.005, 52],
              [11.008, 52.001],
              [11.01, 52],
              [11.015, 52],
            ],
          },
          direction,
          at,
          speed: 60,
        },
        {
          site: "local",
          geometry: point(11.006, 52),
          direction: { basis: "compass", value: "unknown", compass: "W" },
          at,
          speed: 45,
        },
      ],
      NOW,
    );
    await matchSensors(sql, () => NOW);
    await matchSensors(sql, () => NOW);
    const rows =
      await sql`SELECT subject_key,segment_id,from_fraction,to_fraction FROM conditions.sensor_segment WHERE segment_id LIKE '70_:%' ORDER BY subject_key,segment_id`;
    expect(rows).toEqual([
      {
        subject_key: siteKey(SRC, "link"),
        segment_id: "700:b",
        from_fraction: 0,
        to_fraction: expect.closeTo(0.5, 4),
      },
      {
        subject_key: siteKey(SRC, "link"),
        segment_id: "701:b",
        from_fraction: expect.closeTo(0.5, 4),
        to_fraction: 1,
      },
      {
        subject_key: siteKey(SRC, "local"),
        segment_id: "700:b",
        from_fraction: expect.closeTo(0.4, 4),
        to_fraction: expect.closeTo(0.4, 4),
      },
    ]);
    await writeSensorObservations(sql, () => NOW);
    expect(
      await sql`SELECT segment_id,current_kph,sample_count,from_fraction,to_fraction FROM conditions.segment_observation WHERE segment_id LIKE '70_:%' ORDER BY segment_id,from_fraction`,
    ).toEqual([
      {
        segment_id: "700:b",
        current_kph: 25,
        sample_count: 1,
        from_fraction: 0,
        to_fraction: expect.closeTo(0.5),
      },
      {
        segment_id: "700:b",
        current_kph: 45,
        sample_count: 1,
        from_fraction: expect.closeTo(0.4),
        to_fraction: expect.closeTo(0.4),
      },
      {
        segment_id: "701:b",
        current_kph: 25,
        sample_count: 1,
        from_fraction: expect.closeTo(0.5),
        to_fraction: 1,
      },
    ]);
    // Adding a second sensor on the same stretch also changes the
    // population of the median, even when the old binding survives.
    await sql`INSERT INTO conditions.segment_profile
      (segment_id,from_fraction,to_fraction,dow,tod_hour,speed_kph,sample_count,computed_at)
      SELECT segment_id,from_fraction,to_fraction,1,7,25,30,${NOW}
      FROM conditions.sensor_segment WHERE segment_id='700:b' AND subject_key=${siteKey(SRC, "link")}`;
    await matchSensors(sql, () => NOW);
    expect(
      await sql`SELECT 1 FROM conditions.segment_profile WHERE segment_id='700:b'`,
    ).toHaveLength(1);
    await writeSiteReadings(
      sql,
      SRC,
      [{ site: "another", geometry, direction, at, speed: 45 }],
      NOW,
    );
    await matchSensors(sql, () => NOW);
    expect(
      await sql`SELECT 1 FROM conditions.segment_profile WHERE segment_id='700:b'`,
    ).toHaveLength(0);
    // The disappearing link shares the road with another measured stretch.
    await sql`INSERT INTO conditions.segment_profile
      (segment_id,from_fraction,to_fraction,dow,tod_hour,speed_kph,sample_count,computed_at)
      SELECT segment_id,from_fraction,to_fraction,1,7,25,30,${NOW}
      FROM conditions.sensor_segment WHERE segment_id='700:b' AND subject_key=${siteKey(SRC, "link")}
      UNION ALL SELECT '700:b',0.6,0.9,1,7,45,30,${NOW}::timestamptz`;
    await sql`DELETE FROM conditions.road_segment WHERE segment_id='701:b'`;
    await matchSensors(sql, () => NOW);
    expect(
      await sql`SELECT segment_id FROM conditions.sensor_segment WHERE subject_key=${siteKey(SRC, "link")}`,
    ).toEqual([]);
    expect(
      await sql`SELECT from_fraction FROM conditions.segment_profile WHERE segment_id='700:b'`,
    ).toEqual([{ from_fraction: 0.6 }]);
  }, 30000);
  it("stops publishing a site's old direction as soon as its reading changes", async () => {
    await seedSegment("800:f", 800, "LINESTRING(12 52,12.01 52)");
    const base = { site: "turn", geometry: point(12.005, 52), speed: 40 };
    await writeSiteReadings(
      sql,
      SRC,
      [{ ...base, at, direction: { basis: "compass", value: "unknown", compass: "E" } }],
      NOW,
    );
    await matchSensors(sql, () => NOW);
    await writeSensorObservations(sql, () => NOW);
    const speeds = () =>
      sql`SELECT current_kph FROM conditions.segment_observation WHERE segment_id='800:f'`;
    expect(await speeds()).toEqual([{ current_kph: 40 }]);
    const later = "2026-01-01T00:01:00.000Z";
    await writeSiteReadings(
      sql,
      SRC,
      [
        {
          ...base,
          at: later,
          speed: 90,
          direction: { basis: "compass", value: "unknown", compass: "W" },
        },
      ],
      later,
    );
    await writeSensorObservations(sql, () => later);
    expect(await speeds()).toEqual([]);
    await matchSensors(sql, () => later);
    expect(
      await sql`SELECT segment_id FROM conditions.sensor_segment WHERE subject_key=${siteKey(SRC, base.site)}`,
    ).toEqual([]);
  }, 30000);
});
