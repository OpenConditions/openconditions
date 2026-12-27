import { buildRegistry, kernelModule } from "@openconditions/model";
import { createTestDatabase, type TestDatabase } from "@openconditions/test-database";
import { afterAll, beforeAll, expect, it } from "vitest";
import { scanLatestObservations } from "../db/records.js";
import { readSeries } from "../observations.js";
import type { QueryRunner } from "../query-runner.js";

let db: TestDatabase;
const registry = buildRegistry([
  kernelModule,
  {
    name: "daily",
    entries: [
      { entry: "domain", code: "roads", description: "Roads" },
      {
        entry: "property",
        domain: "roads",
        code: "traffic.speed",
        description: "Speed",
        version: "1.0",
        subjects: [{ kind: "feature" }],
        result: { type: "quantity", unit: "km/h" },
        retention: { rawDays: 2, rollup: { period: "daily" } },
      },
    ],
  },
]);

beforeAll(async () => {
  db = await createTestDatabase();
  await db.sql`
    INSERT INTO conditions.observation_latest
      (series_id, effective_from, since_at, subject_key, property, source_id, subject_kind,
       access_mode, result_type, template_hash, reading, template, retention_days)
    SELECT n, now(), now(), 'feature:' || n, 'traffic.speed', 'demo', 'feature',
           'bulk', 'quantity', 'h', jsonb_build_object('id', 'r' || n), '{}', 2
      FROM unnest(ARRAY[2, 9, 10, 9007199254740993, 9007199254740994]::bigint[]) AS ids(n)`;
  await db.sql`
    INSERT INTO conditions.observation_rollup_daily (series_id, day_utc, sample_count, min, max, mean)
    SELECT 2, DATE '2026-10-01' + n, 1, n, n, n FROM generate_series(0, 3) AS days(n)`;
});

afterAll(async () => {
  await db?.close();
});

it("archives each series once in numeric order, even across a bigint page boundary", async () => {
  const pages = [];
  for await (const page of scanLatestObservations(db.sql, { pageSize: 2 })) {
    pages.push(page.map((record) => record["id"]));
    // Bound a broken cursor that keeps admitting its last row.
    expect(pages.length).toBeLessThanOrEqual(3);
  }
  expect(pages).toEqual([["r2", "r9"], ["r10", "r9007199254740993"], ["r9007199254740994"]]);
});

it("filters daily UTC bucket starts against unaligned bounds and resumes west of UTC", async () => {
  await db.sql.begin(async (tx) => {
    await tx`SET LOCAL TIME ZONE 'America/New_York'`;
    const runner: QueryRunner = {
      execute: async <T>(query: string, params?: unknown[]) =>
        (await tx.unsafe(query, params as never)) as T,
    };
    const selector = {
      scope: "operator",
      subjectKey: "feature:2",
      property: "traffic.speed",
    } as const;
    const query = {
      resolution: "daily",
      from: new Date("2026-10-01T12:00Z"),
      to: new Date("2026-10-03T12:00Z"),
      limit: 1,
    } as const;
    const first = await readSeries(runner, registry, selector, query);
    expect(first).toMatchObject({
      status: "found",
      rollups: [{ start: "2026-10-02T00:00:00.000Z" }],
      next: "2026-10-02T00:00:00.000Z",
    });
    if (first.status !== "found" || first.next === null) throw new Error("Missing first page");
    expect(
      await readSeries(runner, registry, selector, { ...query, cursor: first.next }),
    ).toMatchObject({
      status: "found",
      rollups: [{ start: "2026-10-03T00:00:00.000Z" }],
      next: null,
    });
  });
});
