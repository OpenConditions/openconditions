import { SPEED_BIN_WIDTH_KPH } from "@openconditions/storage";
import type postgres from "postgres";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deriveSegmentProfiles } from "../pipeline/segment-profile.js";
import { bindSite, seedSpeedHour, siteKey, writeSiteReadings } from "./helpers/flow-series.js";
import { useTestSql } from "./helpers/integration-sql.js";

let sql: postgres.Sql;

const NOW = "2026-01-01T00:00:00.000Z";

// A FIXED summer instant (not derived from Date.now()): 2024-07-01T06:00:00Z is
// 08:00 CEST in Europe/Amsterdam (UTC+2 in summer) and 2024-07-01 is a Monday
// (dow 1). Pinned so the UTC->local AT TIME ZONE assertion is deterministic
// year-round — a Date.now()-relative seed would land outside DST (~late Oct-late
// Mar), where the same UTC hour maps to local hour 7 and the test would flap.
const SUMMER_UTC_HOUR6 = new Date("2024-07-01T06:00:00.000Z");

function utcHour6Base(daysAgo: number): Date {
  const base = new Date(Date.now() - daysAgo * 86_400_000);
  base.setUTCHours(6, 0, 0, 0);
  return base;
}

async function seedChain(opts: {
  wayId: number;
  region: string;
  segmentId: string;
}): Promise<void> {
  await sql`
    INSERT INTO conditions.osm_road (way_id, geom, highway, oneway, region, imported_at)
    VALUES (${opts.wayId}, ST_SetSRID(ST_GeomFromText('LINESTRING(5.0 52.0, 5.1 52.0)'), 4326),
      'motorway', true, ${opts.region}, ${NOW})`;
  await sql`
    INSERT INTO conditions.road_segment
      (segment_id, way_id, dir, geom, highway, length_m, min_zoom, free_flow_kph, computed_at)
    VALUES (${opts.segmentId}, ${opts.wayId}, 'f',
      ST_SetSRID(ST_GeomFromText('LINESTRING(5.0 52.0, 5.1 52.0)'), 4326),
      'motorway', 8000, 5, 120, ${NOW})`;
}

/** One hour of a site's rolled-up speeds; the profiles read the hourly rollup. */
async function seedSpeedSamples(
  segmentId: string,
  site: string,
  speeds: number[],
  base: Date,
): Promise<void> {
  await seedSpeedHour(sql, "src", site, speeds, base, { type: "Point", coordinates: [5.05, 52.0] });
  await bindSite(sql, siteKey("src", site), segmentId, NOW, 0, 1);
}

beforeEach(() =>
  vi.stubEnv(
    "SEGMENT_REGIONS",
    JSON.stringify([{ id: "nl", bbox: [3.31, 50.75, 7.09, 53.51], tz: "Europe/Amsterdam" }]),
  ),
);
afterEach(() => vi.unstubAllEnvs());

useTestSql(
  (client) => {
    sql = client;
  },
  { max: 3 },
);

describe("deriveSegmentProfiles", () => {
  it("buckets by REGION-LOCAL hour, not the UTC instant (rush-hour offset regression)", async () => {
    await seedChain({ wayId: 1, region: "nl", segmentId: "A:f" });

    const speeds = [50, 60, 70, 80, 90]; // median 70
    await seedSpeedSamples("A:f", "a", speeds, SUMMER_UTC_HOUR6);

    // The pinned instant is ~2 years before now(); widen the window so it stays
    // inside the rolling window regardless of the wall clock.
    const { upserted } = await deriveSegmentProfiles(sql, () => "2026-07-08T03:30:00.000Z", {
      windowDays: 3650,
      minSamples: 5,
    });
    expect(upserted).toBe(1);

    const rows = await sql<
      { dow: number; tod_hour: number; speed_kph: number; sample_count: number }[]
    >`
      SELECT dow, tod_hour, speed_kph, sample_count
      FROM conditions.segment_profile WHERE segment_id = 'A:f'`;
    expect(rows).toHaveLength(1);
    // LOCAL hour 8 (Europe/Amsterdam, CEST), not the UTC instant's hour 6.
    expect(rows[0]!.tod_hour).toBe(8);
    // 2024-07-01 is a Monday -> local dow 1 (Valhalla's Sunday-first convention).
    expect(rows[0]!.dow).toBe(1);
    // Median 70; the histogram resolves to the containing bin's midpoint, so it
    // lands within one bin rather than exactly on the sample.
    expect(Math.abs(rows[0]!.speed_kph - 70)).toBeLessThanOrEqual(SPEED_BIN_WIDTH_KPH);
    expect(rows[0]!.sample_count).toBe(5);
  }, 60_000);

  it("a derived profile records the sources it was built from", async () => {
    await seedChain({ wayId: 4, region: "nl", segmentId: "D:f" });
    await seedSpeedSamples("D:f", "d1", [50, 60, 70], SUMMER_UTC_HOUR6);
    await seedSpeedHour(sql, "other", "d2", [60, 70], SUMMER_UTC_HOUR6, {
      type: "Point",
      coordinates: [5.05, 52.0],
    });
    await bindSite(sql, siteKey("other", "d2"), "D:f", NOW, 0, 1);
    // A source whose readings sit in another hour contributes only to that hour.
    const otherHour = new Date(SUMMER_UTC_HOUR6.getTime() + 3_600_000);
    await seedSpeedSamples("D:f", "d1", [50, 60, 70, 80, 90], otherHour);

    await deriveSegmentProfiles(sql, () => "2026-07-08T03:30:00.000Z", {
      windowDays: 3650,
      minSamples: 5,
    });

    const rows = await sql<{ tod_hour: number; contributing: string[] }[]>`
      SELECT tod_hour, contributing FROM conditions.segment_profile
      WHERE segment_id = 'D:f' ORDER BY tod_hour`;
    expect(rows.map((r) => [r.tod_hour, [...r.contributing].sort()])).toEqual([
      [8, ["other", "src"]],
      [9, ["src"]],
    ]);
  }, 60_000);

  it("drops samples for a region absent from the tz CASE via the tzmap.tz IS NOT NULL guard", async () => {
    await seedChain({ wayId: 2, region: "xx-unmapped", segmentId: "B:f" });

    const base = utcHour6Base(6);
    await seedSpeedSamples("B:f", "b", [50, 60, 70, 80, 90], base);

    await deriveSegmentProfiles(sql, () => "2026-07-08T03:30:00.000Z", {
      windowDays: 42,
      minSamples: 5,
    });

    const rows = await sql<{ n: number }[]>`
      SELECT count(*)::int AS n FROM conditions.segment_profile WHERE segment_id = 'B:f'`;
    expect(rows[0]!.n).toBe(0);
  }, 30_000);

  it("skips an in-window bucket seeded below minSamples via the HAVING clause", async () => {
    await seedChain({ wayId: 3, region: "nl", segmentId: "C:f" });

    const base = utcHour6Base(5);
    await seedSpeedSamples("C:f", "c", [70, 72, 74], base); // 3 rows, below minSamples

    await deriveSegmentProfiles(sql, () => "2026-07-08T03:30:00.000Z", {
      windowDays: 42,
      minSamples: 5,
    });

    const rows = await sql<{ n: number }[]>`
      SELECT count(*)::int AS n FROM conditions.segment_profile WHERE segment_id = 'C:f'`;
    expect(rows[0]!.n).toBe(0);
  }, 30_000);
});

it("skips profile SQL when region coverage is not configured", async () => {
  vi.stubEnv("SEGMENT_REGIONS", "");
  const query = vi.fn();
  expect(await deriveSegmentProfiles(query as unknown as postgres.Sql, () => NOW)).toEqual({
    upserted: 0,
  });
  expect(query).not.toHaveBeenCalled();
});

it("keeps only nonempty stretches, and retires buckets that lose their samples", async () => {
  for (const [id, end] of [
    [15, 0.5],
    [16, 0.75],
  ] as const) {
    const segmentId = `${id}:f`;
    await seedChain({ wayId: id, region: "nl", segmentId });
    await seedSpeedSamples(segmentId, String(id), [10, 12, 16, 20, 22], SUMMER_UTC_HOUR6);
    await sql`UPDATE conditions.sensor_segment SET from_fraction=0.5,to_fraction=${end} WHERE segment_id=${segmentId}`;
  }
  await deriveSegmentProfiles(sql, () => NOW, { windowDays: 3650, minSamples: 5 });
  expect(
    await sql`SELECT segment_id,from_fraction,to_fraction FROM conditions.segment_profile WHERE segment_id IN ('15:f','16:f')`,
  ).toEqual([{ segment_id: "16:f", from_fraction: 0.5, to_fraction: 0.75 }]);
  await deriveSegmentProfiles(sql, () => NOW, { windowDays: 3650, minSamples: 6 });
  expect(await sql`SELECT * FROM conditions.segment_profile WHERE segment_id='16:f'`).toEqual([]);
});

it("does not move the old weekly speeds when a sensor changes location", async () => {
  await seedChain({ wayId: 123, region: "nl", segmentId: "123:f" });
  const site = "moved";
  const old = utcHour6Base(5);
  await seedSpeedSamples("123:f", site, [10, 10, 10, 10, 10], old);
  const now = new Date().toISOString();
  await writeSiteReadings(
    sql,
    "src",
    [
      {
        site,
        at: now,
        geometry: {
          type: "LineString",
          coordinates: [
            [5.01, 52],
            [5.02, 52],
          ],
        },
        speed: 80,
      },
    ],
    now,
  );
  await sql`UPDATE conditions.sensor_segment ss SET from_fraction=0.1,to_fraction=0.2,
    location_hash=md5((l.template->'location')::text) FROM conditions.observation_latest l
    WHERE l.subject_key=ss.subject_key AND ss.segment_id='123:f'`;
  await deriveSegmentProfiles(sql, () => now, { minSamples: 5 });
  expect(await sql`SELECT * FROM conditions.segment_profile WHERE segment_id='123:f'`).toEqual([]);
});

it("rolls back earlier profile retirements when a later batch loses its room", async () => {
  await sql`INSERT INTO conditions.segment_profile
    (segment_id,from_fraction,to_fraction,dow,tod_hour,speed_kph,sample_count,computed_at)
    SELECT 'absent-'||i,0,1,1,1,50,20,now() FROM generate_series(1,513) AS t(i)`;
  let batches = 0;
  await expect(
    deriveSegmentProfiles(sql, () => NOW, {
      beforeBatch: async (tx) => {
        if (++batches === 2) {
          const [row] =
            await tx`SELECT count(*)::int AS n FROM conditions.segment_profile WHERE segment_id LIKE 'absent-%'`;
          expect(row!.n).toBeLessThan(513);
          throw new Error("storage withdrawn");
        }
      },
    }),
  ).rejects.toThrow("storage withdrawn");
  expect(
    await sql`SELECT 1 FROM conditions.segment_profile WHERE segment_id LIKE 'absent-%'`,
  ).toHaveLength(513);
  await deriveSegmentProfiles(sql, () => NOW);
  expect(
    await sql`SELECT 1 FROM conditions.segment_profile WHERE segment_id LIKE 'absent-%'`,
  ).toHaveLength(0);
});
