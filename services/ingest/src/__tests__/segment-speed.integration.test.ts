import type postgres from "postgres";
import { describe, expect, it } from "vitest";
import { publishFlows, writeModel } from "../pipeline/publish.js";
import {
  fuseSegmentSpeed,
  propagateSegmentSpeed,
  writeSensorObservations,
} from "../pipeline/segment-speed.js";
import { openPollAttempt, upsertSourceStatus } from "../pipeline/source-status.js";
import {
  bindSite,
  draft,
  seedFlowSource,
  siteKey,
  writeSiteReadings,
} from "./helpers/flow-series.js";
import { useTestSql } from "./helpers/integration-sql.js";
import { referenceSegmentSeeder } from "./helpers/reference-segment.js";

let sql: postgres.Sql;
let seedRefSegment: ReturnType<typeof referenceSegmentSeeder>;

const NOW = "2026-01-01T00:00:00.000Z";

async function seedSegment(
  segmentId: string,
  wayId: number,
  freeFlowKph: number | null,
): Promise<void> {
  await sql`
    INSERT INTO conditions.road_segment
      (segment_id, way_id, dir, geom, highway, length_m, min_zoom, free_flow_kph, computed_at)
    VALUES (${segmentId}, ${wayId}, 'f',
      ST_SetSRID(ST_GeomFromText('LINESTRING(5.0 52.0, 5.1 52.0)'), 4326),
      'motorway', 8000, 5, ${freeFlowKph}, ${NOW})`;
}

/** The source each seeded site belongs to, for its subject key. */
const sourceOf = new Map<string, string>();
const SITE = { type: "Point" as const, coordinates: [5.05, 52.0] };

async function seedFlow(
  site: string,
  source: string,
  value: number,
  freeFlowKph: number | null,
  at = NOW,
): Promise<void> {
  sourceOf.set(site, source);
  await writeSiteReadings(
    sql,
    source,
    [{ site, geometry: SITE, at, speed: value, ...(freeFlowKph !== null ? { freeFlowKph } : {}) }],
    NOW,
  );
}

/** A declared-LoS site: no measured speed, a level of service the source states. */
async function seedDeclaredFlow(site: string, source: string, los: string): Promise<void> {
  sourceOf.set(site, source);
  await writeSiteReadings(sql, source, [{ site, geometry: SITE, at: NOW, los }], NOW);
}

async function seedSensorSegment(site: string, segmentId: string): Promise<void> {
  await bindSite(sql, siteKey(sourceOf.get(site)!, site), segmentId, NOW, 0, 1);
}

async function seedMeasuredSpeed(
  segmentId: string,
  currentKph: number,
  freeFlowKph: number,
): Promise<void> {
  const ratio = currentKph / freeFlowKph;
  const los =
    ratio >= 0.85 ? "free_flow" : ratio >= 0.5 ? "heavy" : ratio >= 0.15 ? "queuing" : "stationary";
  await sql`
    INSERT INTO conditions.segment_speed
      (from_fraction, to_fraction, segment_id, current_kph, free_flow_kph, speed_ratio, los, confidence, source_tier, contributing, is_estimated, observed_at, updated_at)
    VALUES (0, 1, ${segmentId}, ${currentKph}, ${freeFlowKph}, ${ratio}, ${los},
      'measured', 'sensor', ARRAY['test-source'], false, ${NOW}, ${NOW})`;
}

async function seedObservation(
  segmentId: string,
  source: string,
  sourceTier: string,
  currentKph: number,
  observedAt: string,
  expiresAt: string | null,
): Promise<void> {
  await sql`
    INSERT INTO conditions.segment_observation
      (from_fraction, to_fraction, segment_id, source, source_tier, current_kph, free_flow_kph, speed_ratio, los, confidence_score, sample_count, observed_at, expires_at)
    VALUES (0, 1, ${segmentId}, ${source}, ${sourceTier}, ${currentKph}, 100, ${currentKph / 100}, 'heavy', 0.9, 1,
      ${observedAt}, ${expiresAt})`;
}

useTestSql(
  (client) => {
    sql = client;
    seedRefSegment = referenceSegmentSeeder(client, NOW);
  },
  { max: 3 },
);

describe("writeSensorObservations", () => {
  it("upserts one segment_observation row per (segment, source), averaging across every " +
    "sensor of that source bound to the segment", async () => {
    await seedSegment("201:f", 201, 100);
    await seedFlow("nrw-1:1", "de-nw-verkehr-events", 50, 100);
    await seedSensorSegment("nrw-1:1", "201:f");

    const first = await writeSensorObservations(sql, () => NOW);
    expect(first.written).toBe(1);

    const rows = await sql<
      {
        source_tier: string;
        current_kph: number;
        speed_ratio: number;
        los: string;
        sample_count: number;
        observed_at: Date;
        expires_at: Date;
      }[]
    >`SELECT source_tier, current_kph, speed_ratio, los, sample_count, observed_at, expires_at
        FROM conditions.segment_observation WHERE segment_id = '201:f' AND source = 'de-nw-verkehr-events'`;
    expect(rows).toHaveLength(1);
    const row = rows[0]!;
    expect(row.source_tier).toBe("sensor");
    expect(Number(row.current_kph)).toBeCloseTo(50, 5);
    expect(Number(row.speed_ratio)).toBeCloseTo(0.5, 5);
    expect(row.los).toBe("heavy");
    expect(Number(row.sample_count)).toBe(1);
    expect(row.expires_at.getTime()).toBeGreaterThan(row.observed_at.getTime());

    // A second sensor of the same source bound to the same segment: the
    // row must be averaged in place, not duplicated.
    await seedFlow("nrw-2:1", "de-nw-verkehr-events", 70, 100);
    await seedSensorSegment("nrw-2:1", "201:f");

    const second = await writeSensorObservations(sql, () => NOW);
    expect(second.written).toBe(1);

    const merged = await sql<{ current_kph: number; sample_count: number }[]>`
        SELECT current_kph, sample_count FROM conditions.segment_observation
        WHERE segment_id = '201:f' AND source = 'de-nw-verkehr-events'`;
    expect(merged).toHaveLength(1);
    expect(Number(merged[0]!.current_kph)).toBeCloseTo(60, 5);
    expect(Number(merged[0]!.sample_count)).toBe(2);
  }, 30_000);

  it("keeps one row per (segment, source): two sources on one segment produce two rows, each averaged within its own source", async () => {
    await seedSegment("203:f", 203, 100);
    await seedFlow("nrw-a:1", "de-nw-verkehr-events", 50, 100);
    await seedSensorSegment("nrw-a:1", "203:f");
    await seedFlow("trv-a:1", "se-trafikverket-flow", 70, 100);
    await seedSensorSegment("trv-a:1", "203:f");

    await writeSensorObservations(sql, () => NOW);

    const rows = await sql<{ source: string; current_kph: number; sample_count: number }[]>`
      SELECT source, current_kph, sample_count FROM conditions.segment_observation
      WHERE segment_id = '203:f' ORDER BY source`;
    expect(rows).toHaveLength(2);
    expect(rows.map((r) => r.source)).toEqual(["de-nw-verkehr-events", "se-trafikverket-flow"]);
    const bySource = new Map(rows.map((r) => [r.source, r]));
    expect(Number(bySource.get("de-nw-verkehr-events")!.current_kph)).toBeCloseTo(50, 5);
    expect(Number(bySource.get("de-nw-verkehr-events")!.sample_count)).toBe(1);
    expect(Number(bySource.get("se-trafikverket-flow")!.current_kph)).toBeCloseTo(70, 5);
    expect(Number(bySource.get("se-trafikverket-flow")!.sample_count)).toBe(1);
  }, 30_000);

  it("leaves los 'unknown' and speed_ratio NULL when no free-flow speed is known (Trafikverket-like)", async () => {
    await seedSegment("202:f", 202, null);
    await seedFlow("trv-1:1", "se-trafikverket-flow", 50, null);
    await seedSensorSegment("trv-1:1", "202:f");

    await writeSensorObservations(sql, () => NOW);

    const rows = await sql<
      { los: string; speed_ratio: number | null; free_flow_kph: number | null }[]
    >`SELECT los, speed_ratio, free_flow_kph FROM conditions.segment_observation
      WHERE segment_id = '202:f' AND source = 'se-trafikverket-flow'`;
    expect(rows).toHaveLength(1);
    expect(rows[0]!.los).toBe("unknown");
    expect(rows[0]!.speed_ratio).toBeNull();
    expect(rows[0]!.free_flow_kph).toBeNull();
  }, 30_000);
});

describe("writeSensorObservations — sources", () => {
  it("reads only the flow feeds of the roads domain", async () => {
    await seedSegment("206:f", 206, 100);
    await seedFlow("road-1", "nl-road-flow", 80, 100);
    await seedSensorSegment("road-1", "206:f");
    sourceOf.set("water-1", "nl-water-flow");
    await writeSiteReadings(
      sql,
      "nl-water-flow",
      [{ site: "water-1", geometry: SITE, at: NOW, speed: 10, freeFlowKph: 100 }],
      NOW,
      { domain: "waterways" },
    );
    await seedSensorSegment("water-1", "206:f");

    await writeSensorObservations(sql, () => NOW);
    const rows = await sql<{ source: string }[]>`
      SELECT source FROM conditions.segment_observation WHERE segment_id = '206:f'`;
    expect(rows).toEqual([{ source: "nl-road-flow" }]);
  }, 30_000);
});

describe("writeSensorObservations — readings", () => {
  it("reads only readings younger than 15 minutes", async () => {
    await seedSegment("204:f", 204, 100);
    await seedFlow("old-1", "de-nw-verkehr-events", 30, 100, "2025-12-31T23:40:00.000Z");
    await seedSensorSegment("old-1", "204:f");
    await seedFlow("new-1", "de-nw-verkehr-events", 80, 100, "2025-12-31T23:50:00.000Z");
    await seedSensorSegment("new-1", "204:f");

    await writeSensorObservations(sql, () => NOW);
    const [row] = await sql<{ current_kph: number; sample_count: number; observed_at: Date }[]>`
      SELECT current_kph, sample_count, observed_at FROM conditions.segment_observation
       WHERE segment_id = '204:f'`;
    expect(Number(row!.current_kph)).toBeCloseTo(80, 5);
    expect(Number(row!.sample_count)).toBe(1);
    expect(row!.observed_at).toEqual(new Date("2025-12-31T23:50:00.000Z"));
  }, 30_000);

  it("ages a reading over a period from the period's end", async () => {
    await seedSegment("214:f", 214, 100);
    sourceOf.set("period-1", "de-period-flow");
    // A 15-minute mean that ended 5 minutes ago began 20 minutes ago.
    await writeSiteReadings(
      sql,
      "de-period-flow",
      [
        {
          site: "period-1",
          geometry: SITE,
          at: "2025-12-31T23:40:00.000Z",
          until: "2025-12-31T23:55:00.000Z",
          speed: 70,
          freeFlowKph: 100,
        },
      ],
      NOW,
    );
    await seedSensorSegment("period-1", "214:f");

    await writeSensorObservations(sql, () => NOW);
    const [row] = await sql<{ current_kph: number; observed_at: Date }[]>`
      SELECT current_kph, observed_at FROM conditions.segment_observation
       WHERE segment_id = '214:f'`;
    expect(Number(row?.current_kph)).toBeCloseTo(70, 5);
    expect(row!.observed_at).toEqual(new Date("2025-12-31T23:55:00.000Z"));
  }, 30_000);

  it("falls back to the segment's free-flow speed when the reading carries no baseline", async () => {
    await seedSegment("205:f", 205, 80);
    await seedFlow("nobase-1", "de-nw-verkehr-events", 40, null);
    await seedSensorSegment("nobase-1", "205:f");

    await writeSensorObservations(sql, () => NOW);
    const [row] = await sql<{ free_flow_kph: number; los: string }[]>`
      SELECT free_flow_kph, los FROM conditions.segment_observation WHERE segment_id = '205:f'`;
    expect(Number(row!.free_flow_kph)).toBe(80);
    expect(row!.los).toBe("heavy");
  }, 30_000);
});

describe("fuseSegmentSpeed", () => {
  it("reduces multiple live segment_observation rows to one measured segment_speed row, " +
    "taking the highest tier (authoritative over sensor) and listing all live sources in " +
    "contributing; an expired observation is ignored entirely", async () => {
    await seedSegment("301:f", 301, 100);
    await seedObservation(
      "301:f",
      "de-nw-verkehr-events",
      "sensor",
      50,
      NOW,
      "2026-01-01T00:15:00.000Z",
    );
    await seedObservation(
      "301:f",
      "incident-authority",
      "authoritative",
      80,
      NOW,
      "2026-01-01T00:15:00.000Z",
    );
    await seedObservation(
      "301:f",
      "stale-peer",
      "peer",
      30,
      "2025-12-31T00:00:00.000Z",
      "2025-12-31T00:15:00.000Z",
    );

    // Prior tests in this file seed their own segments' observations into
    // the same shared database, so `measured` legitimately covers every
    // segment with a still-live observation, not just this test's `301:f`.
    const [liveRow] = await sql<{ count: string }[]>`
        SELECT count(DISTINCT segment_id)::text AS count FROM conditions.segment_observation
        WHERE expires_at IS NULL OR expires_at > ${NOW}::timestamptz`;

    const result = await fuseSegmentSpeed(sql, () => NOW);
    expect(result.measured).toBe(Number(liveRow?.count));

    const rows = await sql<
      {
        current_kph: number;
        source_tier: string;
        confidence: string;
        is_estimated: boolean;
        contributing: string[];
      }[]
    >`SELECT current_kph, source_tier, confidence, is_estimated, contributing
        FROM conditions.segment_speed WHERE segment_id = '301:f'`;
    expect(rows).toHaveLength(1);
    const row = rows[0]!;
    expect(Number(row.current_kph)).toBeCloseTo(80, 5);
    expect(row.source_tier).toBe("authoritative");
    expect(row.confidence).toBe("measured");
    expect(row.is_estimated).toBe(false);
    expect([...row.contributing].sort()).toEqual(["de-nw-verkehr-events", "incident-authority"]);
  }, 30_000);
});

describe("propagateSegmentSpeed", () => {
  it("lends a measured segment's absolute speed onto a continuing same-ref/highway gap segment " +
    "(ratio recomputed against the gap's own free-flow speed), never overwrites a segment that " +
    "already has its own speed row, rejects an endpoint-adjacent but antiparallel (reversed-twin) " +
    "neighbor, and clears the estimate once its source measurement is gone", async () => {
    // A: measured, current_kph=40, heading east.
    await seedRefSegment("900:f", 900, "f", "prop-a1", "LINESTRING(5.0 52.0, 5.1 52.0)", 100);
    await seedMeasuredSpeed("900:f", 40, 100);

    // B: continuation of A (B's start = A's end), no speed of its own yet,
    // own free_flow_kph=120 -- the row propagateSegmentSpeed should fill.
    await seedRefSegment("901:f", 901, "f", "prop-a1", "LINESTRING(5.1 52.0, 5.2 52.0)", 120);

    // D: also a valid continuation of A geometrically, but already carries
    // its own measured row -- must survive untouched.
    await seedRefSegment("902:f", 902, "f", "prop-a1", "LINESTRING(5.1 52.0, 5.15 52.0)", 100);
    await seedMeasuredSpeed("902:f", 99, 100);

    // C: the reversed twin of A itself (same endpoints, opposite direction)
    // -- endpoint-adjacent to A but ~180 degrees off bearing, must be rejected.
    await seedRefSegment("903:f", 903, "b", "prop-a1", "LINESTRING(5.1 52.0, 5.0 52.0)", 100);

    await propagateSegmentSpeed(sql, () => NOW);

    const b = await sql<
      {
        is_estimated: boolean;
        confidence: string;
        current_kph: number;
        free_flow_kph: number;
        speed_ratio: number;
        los: string;
        contributing: string[] | null;
      }[]
    >`SELECT is_estimated, confidence, current_kph, free_flow_kph, speed_ratio, los, contributing
        FROM conditions.segment_speed WHERE segment_id = '901:f'`;
    expect(b).toHaveLength(1);
    expect(b[0]!.is_estimated).toBe(true);
    // The estimate keeps its measurement's contributors, so scope reaches it.
    expect(b[0]!.contributing).toEqual(["test-source"]);
    expect(b[0]!.confidence).toBe("estimated");
    expect(Number(b[0]!.current_kph)).toBeCloseTo(40, 5);
    expect(Number(b[0]!.free_flow_kph)).toBeCloseTo(120, 5);
    expect(Number(b[0]!.speed_ratio)).toBeCloseTo(0.3333, 2);
    expect(b[0]!.los).toBe("queuing");

    const d = await sql<{ is_estimated: boolean; confidence: string; current_kph: number }[]>`
        SELECT is_estimated, confidence, current_kph FROM conditions.segment_speed WHERE segment_id = '902:f'`;
    expect(d).toHaveLength(1);
    expect(d[0]!.is_estimated).toBe(false);
    expect(d[0]!.confidence).toBe("measured");
    expect(Number(d[0]!.current_kph)).toBeCloseTo(99, 5);

    const c = await sql`SELECT segment_id FROM conditions.segment_speed WHERE segment_id = '903:f'`;
    expect(c).toHaveLength(0);

    // Stale-estimate regression: once A's own measurement is gone, re-running
    // must clear B's estimate rather than let it survive forever via ON CONFLICT DO NOTHING.
    await sql`DELETE FROM conditions.segment_speed WHERE segment_id = '900:f'`;
    await propagateSegmentSpeed(sql, () => NOW);

    const bAfter =
      await sql`SELECT segment_id FROM conditions.segment_speed WHERE segment_id = '901:f'`;
    expect(bAfter).toHaveLength(0);
  }, 30_000);

  it("does not lend a reading onto a neighbor longer than the length cap even when it is an " +
    "endpoint-adjacent, bearing-aligned continuation", async () => {
    // A: measured, heading east.
    await seedRefSegment("910:f", 910, "f", "prop-len", "LINESTRING(6.0 53.0, 6.1 53.0)", 100);
    await seedMeasuredSpeed("910:f", 40, 100);

    // B: a perfect continuation of A (start = A's end, same eastward bearing)
    // whose stored length exceeds the 3 km cap -- one sensor must not paint it.
    await seedRefSegment(
      "911:f",
      911,
      "f",
      "prop-len",
      "LINESTRING(6.1 53.0, 6.2 53.0)",
      120,
      4000,
    );

    await propagateSegmentSpeed(sql, () => NOW);

    const b = await sql`SELECT segment_id FROM conditions.segment_speed WHERE segment_id = '911:f'`;
    expect(b).toHaveLength(0);
  }, 30_000);

  it("does not lend a reading onto a parallel, bearing-aligned opposite-carriageway neighbor whose " +
    "whole geometry is within tolerance but whose endpoints do not touch the measured segment's endpoints", async () => {
    // A: measured, heading east along lat 53.0.
    await seedRefSegment("920:f", 920, "f", "prop-par", "LINESTRING(7.0 53.0, 7.1 53.0)", 100);
    await seedMeasuredSpeed("920:f", 40, 100);

    // P: same ref/highway, runs parallel ~20 m north and the SAME eastward
    // direction (so the bearing gate does not exclude it). Its whole geometry
    // is within the 50 m tolerance of A, but its start/end are ~6.7 km from
    // A's end/start respectively, so the endpoint-continuation gate rejects it.
    // A blanket whole-geometry ST_DWithin would wrongly fill it.
    await seedRefSegment(
      "921:f",
      921,
      "f",
      "prop-par",
      "LINESTRING(7.0 53.00018, 7.1 53.00018)",
      120,
    );

    await propagateSegmentSpeed(sql, () => NOW);

    const p = await sql`SELECT segment_id FROM conditions.segment_speed WHERE segment_id = '921:f'`;
    expect(p).toHaveLength(0);
  }, 30_000);
});

describe("declared LoS fusion (Verkehrslage)", () => {
  async function fuse(segmentId: string): Promise<{
    current_kph: number | null;
    los: string;
  }> {
    await writeSensorObservations(sql, () => NOW);
    await fuseSegmentSpeed(sql, () => NOW);
    const rows = await sql<{ current_kph: number | null; los: string }[]>`
      SELECT current_kph, los FROM conditions.segment_speed WHERE segment_id = ${segmentId}`;
    expect(rows).toHaveLength(1);
    return rows[0]!;
  }

  it("a LoS-only segment fuses to a row with NULL current_kph and the declared los", async () => {
    await seedSegment("401:f", 401, 100);
    await seedDeclaredFlow("los-a:1", "de-nw-autobahn-los-flow", "queuing");
    await seedSensorSegment("los-a:1", "401:f");

    const row = await fuse("401:f");
    expect(row.current_kph).toBeNull();
    expect(row.los).toBe("queuing");
  }, 30_000);

  it("a both-covered segment keeps the measured speed AND takes the declared los", async () => {
    await seedSegment("402:f", 402, 100);
    await seedFlow("qv-b:1", "de-nw-autobahn-flow", 90, 100); // ratio 0.9 -> free_flow
    await seedSensorSegment("qv-b:1", "402:f");
    await seedDeclaredFlow("los-b:1", "de-nw-autobahn-los-flow", "queuing");
    await seedSensorSegment("los-b:1", "402:f");

    const row = await fuse("402:f");
    expect(Number(row.current_kph)).toBeCloseTo(90, 5);
    expect(row.los).toBe("queuing"); // declared overrides the speed-derived free_flow
  }, 30_000);

  it("a declared free_flow with no speed fuses to free_flow, not the stationary trap", async () => {
    await seedSegment("403:f", 403, 100);
    await seedDeclaredFlow("los-c:1", "de-bw-autobahn-los-flow", "free_flow");
    await seedSensorSegment("los-c:1", "403:f");

    const row = await fuse("403:f");
    expect(row.current_kph).toBeNull();
    expect(row.los).toBe("free_flow");
  }, 30_000);

  it("renews only restated sites, including on validation, and clears a down sensor immediately", async () => {
    const source = { id: "de-polled-los-flow", freshnessWindowSec: 300 };
    await seedFlowSource(sql, source.id);
    const poll = async (at: string, sites: string[], value = "heavy") => {
      const observations = sites.map((site) =>
        draft(source.id, { site, at, geometry: SITE }, "traffic.los", {
          type: "category",
          value,
          vocabulary: "los",
        }),
      );
      const { summary } = await publishFlows(sql, source, {
        output: { features: [], situations: [], observations },
        model: writeModel({ instanceId: "test.local" }),
        now: at,
        durationMs: 1,
        rejected: 0,
        poll: { id: await openPollAttempt(sql, source.id, at), at },
      });
      expect(summary.rejected).toEqual([]);
    };
    await poll("2025-12-31T23:00:00.000Z", ["405", "406"]);
    for (const segment of [405, 406]) {
      await seedSegment(`${segment}:f`, segment, 100);
      sourceOf.set(String(segment), source.id);
      await seedSensorSegment(String(segment), `${segment}:f`);
    }
    await poll("2025-12-31T23:55:00.000Z", ["405"]);
    await upsertSourceStatus(sql, source.id, {
      outcome: "validated_unchanged",
      networkValidated: true,
      attemptAt: "2025-12-31T23:59:00.000Z",
      freshnessWindowSec: 300,
    });
    await writeSensorObservations(sql, () => NOW);
    const rows = () =>
      sql`SELECT segment_id, los, observed_at FROM conditions.segment_observation WHERE source = ${source.id}`;
    expect(await rows()).toEqual([
      { segment_id: "405:f", los: "heavy", observed_at: new Date("2025-12-31T23:59:00.000Z") },
    ]);
    await poll(NOW, ["405"], "unknown");
    await writeSensorObservations(sql, () => NOW);
    expect(await rows()).toEqual([]);
  }, 30_000);

  it("two declared sites in one source-group fuse worst-first (blocked over queuing)", async () => {
    await seedSegment("404:f", 404, 100);
    await seedDeclaredFlow("los-d1:1", "de-nw-autobahn-los-flow", "blocked");
    await seedSensorSegment("los-d1:1", "404:f");
    await seedDeclaredFlow("los-d2:1", "de-nw-autobahn-los-flow", "queuing");
    await seedSensorSegment("los-d2:1", "404:f");

    const row = await fuse("404:f");
    expect(row.los).toBe("blocked");
  }, 30_000);
});

it("averages only overlapping intervals, keeps points separate and retires stale splits", async () => {
  await seedSegment("8901:f", 8901, 100);
  for (const [site, from, to, kph] of [
    ["left", 0, 0.5, 20],
    ["right", 0.25, 0.75, 60],
    ["point", 0.4, 0.4, 95],
  ] as const) {
    await seedFlow(site, "bounds", kph, 100);
    await bindSite(sql, siteKey("bounds", site), "8901:f", NOW, from, to);
  }
  const read = async () => {
    await writeSensorObservations(sql, () => NOW);
    await fuseSegmentSpeed(sql, () => NOW);
    return sql`SELECT from_fraction,to_fraction,current_kph FROM conditions.segment_speed WHERE segment_id='8901:f' ORDER BY from_fraction`;
  };
  expect(await read()).toEqual([
    { from_fraction: 0, to_fraction: 0.25, current_kph: 20 },
    { from_fraction: 0.25, to_fraction: 0.5, current_kph: 40 },
    { from_fraction: 0.4, to_fraction: 0.4, current_kph: 95 },
    { from_fraction: 0.5, to_fraction: 0.75, current_kph: 60 },
  ]);
  await sql`DELETE FROM conditions.observation_latest WHERE subject_key=${siteKey("bounds", "left")}`;
  expect(await read()).toEqual([
    { from_fraction: 0.25, to_fraction: 0.75, current_kph: 60 },
    { from_fraction: 0.4, to_fraction: 0.4, current_kph: 95 },
  ]);
});

it("does not lend a partial speed to the next road", async () => {
  await seedRefSegment("980:f", 980, "f", "short", "LINESTRING(6.0 52.0,6.1 52.0)", 100);
  await seedRefSegment("981:f", 981, "f", "short", "LINESTRING(6.1 52.0,6.11 52.0)", 100);
  await seedMeasuredSpeed("980:f", 20, 100);
  await sql`UPDATE conditions.segment_speed SET from_fraction=0.3,to_fraction=0.6 WHERE segment_id='980:f'`;
  await propagateSegmentSpeed(sql, () => NOW);
  expect(
    await sql`SELECT current_kph FROM conditions.segment_speed WHERE segment_id='981:f'`,
  ).toEqual([]);
});

it("chooses a speed tier and declared traffic state only where their ranges overlap", async () => {
  await seedSegment("8902:f", 8902, 100);
  await seedObservation("8902:f", "background", "peer", 70, NOW, null);
  await seedObservation("8902:f", "local", "authoritative", 20, NOW, null);
  await sql`UPDATE conditions.segment_observation SET from_fraction=0.25,to_fraction=0.75
    WHERE segment_id='8902:f' AND source='local'`;
  await sql`INSERT INTO conditions.segment_observation
    (segment_id,source,source_tier,los,observed_at,from_fraction,to_fraction,confidence_score)
    VALUES ('8902:f','operator','sensor','blocked',${NOW},0.5,1,1)`;
  await fuseSegmentSpeed(sql, () => NOW);
  const rows = await sql`SELECT from_fraction,to_fraction,current_kph,los
    FROM conditions.segment_speed WHERE segment_id='8902:f' ORDER BY from_fraction`;
  expect(rows.map((r) => [r.from_fraction, r.to_fraction, r.current_kph, r.los])).toEqual([
    [0, 0.25, 70, "heavy"],
    [0.25, 0.5, 20, "heavy"],
    [0.5, 0.75, 20, "blocked"],
    [0.75, 1, 70, "blocked"],
  ]);
});
