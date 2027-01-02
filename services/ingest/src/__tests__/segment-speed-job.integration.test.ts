import type postgres from "postgres";
import { describe, expect, it } from "vitest";
import { refreshSegmentSpeed } from "../pipeline/segment-speed.js";
import { bindSite, siteKey, writeSiteReadings } from "./helpers/flow-series.js";
import { useTestSql } from "./helpers/integration-sql.js";
import { referenceSegmentSeeder } from "./helpers/reference-segment.js";

let sql: postgres.Sql;
let seedRefSegment: ReturnType<typeof referenceSegmentSeeder>;

const NOW = "2026-01-01T00:00:00.000Z";

async function seedFlow(
  site: string,
  source: string,
  value: number,
  freeFlowKph: number,
): Promise<string> {
  await writeSiteReadings(
    sql,
    source,
    [
      {
        site,
        geometry: { type: "Point", coordinates: [6.05, 50.0] },
        at: NOW,
        speed: value,
        freeFlowKph,
      },
    ],
    NOW,
  );
  return siteKey(source, site);
}

async function seedSensorSegment(subjectKey: string, segmentId: string): Promise<void> {
  await bindSite(sql, subjectKey, segmentId, NOW, 0, 1);
}

useTestSql(
  (client) => {
    sql = client;
    seedRefSegment = referenceSegmentSeeder(client, NOW);
  },
  { max: 3 },
);

describe("refreshSegmentSpeed", () => {
  it("runs write -> fuse -> propagate in order, yielding one measured segment_speed row for the " +
    "sensored segment and one estimated row for its continuing gap neighbor", async () => {
    // A: bound flow sensor via sensor_segment, current 40 kph on a 100 kph
    // free-flow segment.
    await seedRefSegment("940:f", 940, "f", "job-a1", "LINESTRING(6.0 50.0, 6.1 50.0)", 100);
    const site = await seedFlow("job-sensor:1", "job-test-src", 40, 100);
    await seedSensorSegment(site, "940:f");

    // B: continuation of A (B's start = A's end, same ref/highway), no
    // sensor of its own -- the row propagateSegmentSpeed should fill.
    await seedRefSegment("941:f", 941, "f", "job-a1", "LINESTRING(6.1 50.0, 6.2 50.0)", 120);

    const result = await refreshSegmentSpeed(sql, () => NOW);
    expect(result.written).toBe(1);
    expect(result.measured).toBe(1);
    expect(result.estimated).toBe(1);

    const measured = await sql<
      { is_estimated: boolean; confidence: string; current_kph: number }[]
    >`SELECT is_estimated, confidence, current_kph FROM conditions.segment_speed WHERE segment_id = '940:f'`;
    expect(measured).toHaveLength(1);
    expect(measured[0]!.is_estimated).toBe(false);
    expect(measured[0]!.confidence).toBe("measured");
    expect(Number(measured[0]!.current_kph)).toBeCloseTo(40, 5);

    const estimated = await sql<
      { is_estimated: boolean; confidence: string; current_kph: number; free_flow_kph: number }[]
    >`SELECT is_estimated, confidence, current_kph, free_flow_kph FROM conditions.segment_speed WHERE segment_id = '941:f'`;
    expect(estimated).toHaveLength(1);
    expect(estimated[0]!.is_estimated).toBe(true);
    expect(estimated[0]!.confidence).toBe("estimated");
    expect(Number(estimated[0]!.current_kph)).toBeCloseTo(40, 5);
    expect(Number(estimated[0]!.free_flow_kph)).toBeCloseTo(120, 5);
  }, 30_000);

  it("measures no segment by a source read from a peer", async () => {
    await seedRefSegment("950:f", 950, "f", "job-c1", "LINESTRING(7.0 50.0, 7.1 50.0)", 100);
    const site = await seedFlow("job-sensor:2", "job-peer-src", 40, 100);
    await seedSensorSegment(site, "950:f");
    await sql`
      INSERT INTO conditions.source_authority (source_id, logical_id, origin, chosen_at, chosen_by)
      VALUES ('job-peer-src', 'job-peer-src', 'peer.example.org', ${NOW}, 'test')`;
    const measured = () =>
      sql`SELECT 1 FROM conditions.segment_speed WHERE segment_id = '950:f' AND NOT is_estimated`;
    // A choice takes effect only after the new origin has been read whole.
    await refreshSegmentSpeed(sql, () => NOW);
    expect(await measured()).toHaveLength(1);
    await sql`UPDATE conditions.source_authority SET shown_origin = origin, shown_generation = generation`;
    await refreshSegmentSpeed(sql, () => NOW);
    expect(await measured()).toHaveLength(0);

    await sql`UPDATE conditions.source_authority SET origin = NULL, shown_origin = NULL,
      generation = generation + 1, shown_generation = generation + 1`;
    await refreshSegmentSpeed(sql, () => NOW);
    expect(await measured()).toHaveLength(1);
  }, 30_000);
});
