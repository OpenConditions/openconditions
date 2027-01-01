import { enrichReadings } from "@openconditions/road-network";
import type { RoadFeed } from "@openconditions/roads";
import { SPEED_BIN_WIDTH_KPH, syncSources } from "@openconditions/storage";
import { createTestDatabase, type TestDatabase } from "@openconditions/test-database";
import type postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { deriveBaselines } from "../pipeline/baseline-derive.js";
import { loadBaselineMap } from "../pipeline/baseline-store.js";
import { repoFeed } from "./helpers/catalog.js";
import { draft, seedSpeedHour, siteKey, writeSiteReadings } from "./helpers/flow-series.js";

let db: TestDatabase;
let sql: postgres.Sql;

// Pin base to the top of the hour so the +i-second offsets never spill into an
// adjacent hour.
function inWindowBase(daysAgo: number): Date {
  const base = new Date(Date.now() - daysAgo * 86_400_000);
  base.setUTCMinutes(0, 0, 0);
  return base;
}

async function seed(site: string, speeds: number[], base: Date): Promise<string> {
  return seedSpeedHour(sql, "src", site, speeds, base);
}

beforeAll(async () => {
  db = await createTestDatabase({ pool: { max: 3 } });
  sql = db.sql;
  await syncSources(sql, []);
});

afterAll(async () => {
  await db?.close();
}, 30_000);

describe("deriveBaselines", () => {
  it("discards the mixed hour and keeps an old baseline out of the first poll at a new location", async () => {
    const hour = inWindowBase(2);
    const move = new Date(hour.getTime() + 10 * 60_000).toISOString();
    const before = new Date(hour.getTime() - 3_600_000).toISOString();
    const site = "move";
    const key = siteKey("src", site);
    const old = { type: "Point" as const, coordinates: [5, 52] };
    const next = { type: "Point" as const, coordinates: [6, 52] };
    const acquire = (at: string, geometry: typeof old) =>
      writeSiteReadings(sql, "src", [{ site, at, speed: 15, geometry }], at);
    await acquire(before, old);
    await seed(site, Array(30).fill(100), new Date(before));
    await seed(site, Array(30).fill(90), hour);
    await deriveBaselines(sql);
    const map = await loadBaselineMap(sql, "src");
    expect(map.get(key)?.freeFlowKph).toBe(101);
    const feed = { ...repoFeed("nl-ndw-flow"), id: "src" } as RoadFeed;
    const enrich = (geometry: typeof old) =>
      enrichReadings(
        {
          features: [],
          situations: [],
          observations: [
            draft("src", { site, geometry, at: move }, "traffic.speed", {
              type: "quantity",
              value: 15,
              unit: "km/h",
            }),
          ],
        },
        map,
        { source: feed, format: feed.format },
      );
    expect(enrich(old).situations).toHaveLength(1);
    expect(enrich(next).situations).toEqual([]);
    expect(enrich(next).observations[0]).not.toHaveProperty("baseline");
    await acquire(move, next);
    expect((await loadBaselineMap(sql, "src")).has(key)).toBe(false);
    await deriveBaselines(sql);
    expect(await sql`SELECT 1 FROM conditions.sensor_baseline WHERE subject_key=${key}`).toEqual(
      [],
    );
    await seed(site, Array(30).fill(40), new Date(hour.getTime() + 3_600_000));
    await deriveBaselines(sql);
    expect((await loadBaselineMap(sql, "src")).get(key)?.freeFlowKph).toBe(41);
    await acquire(new Date(hour.getTime() + 2 * 3_600_000).toISOString(), old);
    await acquire(new Date(hour.getTime() + 3 * 3_600_000).toISOString(), next);
    expect((await loadBaselineMap(sql, "src")).has(key)).toBe(false);
  });

  it("expires without a new job when fewer than 30 moving samples would remain", async () => {
    const older = inWindowBase(8);
    const needed = inWindowBase(7);
    const key = await seed("outage", Array(20).fill(100), older);
    await seed("outage", Array(3).fill(70), needed);
    await seed("outage", [...Array(29).fill(60), 0, 0], inWindowBase(3));
    await deriveBaselines(sql);
    const [row] =
      await sql`SELECT valid_until FROM conditions.sensor_baseline WHERE subject_key=${key}`;
    expect(row?.valid_until).toEqual(new Date(needed.getTime() + 28 * 86_400_000));
    expect((await loadBaselineMap(sql, "src")).has(key)).toBe(true);
    await sql`UPDATE conditions.sensor_baseline SET valid_until=now() WHERE subject_key=${key}`;
    expect((await loadBaselineMap(sql, "src")).has(key)).toBe(false);
  });

  it("retires missing and under-sampled baselines atomically with their batch, including a retry", async () => {
    const hour = inWindowBase(3);
    const key = await seed("retire", Array(30).fill(72), hour);
    await deriveBaselines(sql);
    const held = async () =>
      sql`SELECT free_flow_kph FROM conditions.sensor_baseline WHERE subject_key=${key} AND method='derived'`;
    expect(await held()).toEqual([{ free_flow_kph: 73 }]);
    await seed("retire", Array(29).fill(72), hour);
    await sql`ALTER TABLE conditions.sensor_baseline ADD CONSTRAINT refuse_batch CHECK (false) NOT VALID`;
    try {
      await seed("same-batch", Array(30).fill(80), hour);
      await expect(deriveBaselines(sql)).rejects.toThrow(/refuse_batch/);
      expect(await held()).toEqual([{ free_flow_kph: 73 }]);
    } finally {
      await sql`ALTER TABLE conditions.sensor_baseline DROP CONSTRAINT refuse_batch`;
    }
    await deriveBaselines(sql);
    expect(await held()).toEqual([]);
    await seed("retire", Array(30).fill(52), hour);
    await deriveBaselines(sql);
    expect(await held()).toEqual([{ free_flow_kph: 53 }]);
    await sql`DELETE FROM conditions.observation_latest WHERE subject_key=${key}`;
    await deriveBaselines(sql, { batchSites: 1 });
    expect(await held()).toEqual([]);
  });

  it("removes all derived rows on an empty window and leaves native baselines intact", async () => {
    const key = await seed("empty", Array(30).fill(90), inWindowBase(6));
    await deriveBaselines(sql);
    await sql`INSERT INTO conditions.sensor_baseline
      (subject_key,source,dow_bucket,tod_bucket,free_flow_kph,method,sample_count,computed_at)
      VALUES (${key},'src',-1,-1,88,'native',0,now())`;
    expect(await deriveBaselines(sql, { windowDays: 1 })).toEqual({ upserted: 0 });
    expect(
      await sql`SELECT method FROM conditions.sensor_baseline WHERE subject_key=${key}`,
    ).toEqual([{ method: "native" }]);
  });

  it("upserts the overall derived row at the 85th percentile, and no row per weekday and hour", async () => {
    const base = inWindowBase(7); // 7 days ago → safely inside the 28-day window
    const speeds = Array.from({ length: 40 }, (_, i) => 60 + i); // 60..99
    const key = await seed("x", speeds, base);

    const { upserted } = await deriveBaselines(sql, { windowDays: 28, minSamples: 30 });
    expect(upserted).toBeGreaterThanOrEqual(1);

    const rows = await sql<
      {
        dow_bucket: number;
        tod_bucket: number;
        free_flow_kph: number;
        method: string;
        sample_count: number;
      }[]
    >`
      SELECT dow_bucket, tod_bucket, free_flow_kph, method, sample_count
        FROM conditions.sensor_baseline WHERE subject_key = ${key}`;
    expect(rows).toHaveLength(1);
    const [overall] = rows;
    expect(overall).toMatchObject({
      dow_bucket: -1,
      tod_bucket: -1,
      method: "derived",
      sample_count: 40,
    });
    // percentile_cont(0.85) over 60..99 == 60 + 0.85*39 == 93.15; the histogram
    // resolves to the containing bin's midpoint, so it lands within one bin.
    expect(overall!.free_flow_kph).toBeGreaterThan(93.15 - SPEED_BIN_WIDTH_KPH);
    expect(overall!.free_flow_kph).toBeLessThan(93.15 + SPEED_BIN_WIDTH_KPH);
  }, 60_000);

  it("merges a site's hours across weekdays and hours of the day", async () => {
    const weekday = inWindowBase(9);
    const later = new Date(weekday.getTime() + 2 * 86_400_000 + 5 * 3_600_000);
    const key = await seed(
      "spread",
      Array.from({ length: 20 }, () => 50),
      weekday,
    );
    await seed(
      "spread",
      Array.from({ length: 20 }, () => 110),
      later,
    );
    await deriveBaselines(sql, { windowDays: 28, minSamples: 30 });
    const [overall] = await sql<{ free_flow_kph: number; sample_count: number }[]>`
      SELECT free_flow_kph, sample_count FROM conditions.sensor_baseline
       WHERE subject_key = ${key} AND dow_bucket = -1 AND tod_bucket = -1`;
    // Neither hour has the 30 samples on its own; together they do.
    expect(overall!.sample_count).toBe(40);
    expect(overall!.free_flow_kph).toBe(111);
  }, 30_000);

  it("derives every site when the sites take more than one batch", async () => {
    const base = inWindowBase(4);
    const keys: string[] = [];
    for (const [site, speed] of [
      ["batch-a", 70],
      ["batch-b", 90],
      ["batch-c", 120],
    ] as const) {
      keys.push(
        await seed(
          site,
          Array.from({ length: 30 }, () => speed),
          base,
        ),
      );
    }
    await sql`DELETE FROM conditions.sensor_baseline WHERE subject_key = ANY(${keys})`;
    await deriveBaselines(sql, { windowDays: 28, minSamples: 30, batchSites: 2 });
    const rows = await sql<{ subject_key: string; free_flow_kph: number }[]>`
      SELECT subject_key, free_flow_kph FROM conditions.sensor_baseline
       WHERE subject_key = ANY(${keys}) ORDER BY subject_key`;
    expect(rows.map((r) => [r.subject_key, r.free_flow_kph])).toEqual([
      [keys[0], 71],
      [keys[1], 91],
      [keys[2], 121],
    ]);
  }, 30_000);

  it("skips an in-window bucket seeded below minSamples via the HAVING clause", async () => {
    // In-window but only 3 rows: excluded by HAVING count >= minSamples, NOT by
    // the time window — so this fails (would produce a row) if HAVING were dropped.
    const key = await seed("sparse", [70, 72, 74], inWindowBase(5));
    await deriveBaselines(sql, { windowDays: 28, minSamples: 30 });
    const rows = await sql<{ n: number }[]>`
      SELECT count(*)::int AS n FROM conditions.sensor_baseline WHERE subject_key = ${key}`;
    expect(rows[0]!.n).toBe(0);
  }, 30_000);

  it("ignores standstills: a queue's zeros neither drag the free flow down nor make up the count", async () => {
    const base = inWindowBase(3);
    const free = Array.from({ length: 30 }, (_, i) => 100 + (i % 10)); // 100..109
    const key = await seed("queue", [...free, ...Array.from({ length: 40 }, () => 0.5)], base);
    await deriveBaselines(sql, { windowDays: 28, minSamples: 30 });
    const [overall] = await sql<{ free_flow_kph: number; sample_count: number }[]>`
      SELECT free_flow_kph, sample_count FROM conditions.sensor_baseline
       WHERE subject_key = ${key} AND dow_bucket = -1 AND tod_bucket = -1`;
    expect(overall!.sample_count).toBe(30);
    expect(overall!.free_flow_kph).toBeGreaterThan(105);

    const sparse = await seed(
      "mostly-stopped",
      [...free.slice(0, 20), 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
      base,
    );
    await deriveBaselines(sql, { windowDays: 28, minSamples: 30 });
    expect(
      await sql`SELECT 1 FROM conditions.sensor_baseline WHERE subject_key = ${sparse}`,
    ).toEqual([]);
  }, 30_000);
});
