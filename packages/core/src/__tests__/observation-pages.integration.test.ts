import { buildRegistry, kernelModule } from "@openconditions/model";
import { createTestDatabase, type TestDatabase } from "@openconditions/test-database";
import type postgres from "postgres";
import { afterAll, beforeAll, expect, it } from "vitest";
import { scanLatestObservations } from "../db/records.js";
import { readSeries } from "../observations.js";
import type { QueryRunner } from "../query-runner.js";

let db: TestDatabase;
const speedRegistry = (changeOnly: boolean) =>
  buildRegistry([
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
          retention: { rawDays: 2, changeOnly, rollup: { period: "daily" } },
        },
      ],
    },
  ]);

const selector = {
  scope: "operator",
  subjectKey: "feature:2",
  property: "traffic.speed",
} as const;

const runnerFor = (sql: postgres.ISql): QueryRunner => ({
  execute: async <T>(query: string, params?: unknown[]) =>
    (await sql.unsafe(query, params as never)) as T,
});

beforeAll(async () => {
  db = await createTestDatabase();
  await db.sql`
    INSERT INTO conditions.observation_latest
      (publication_version, selection_version, deadline_version,
        series_id, effective_from, since_at, subject_key, property, source_id, subject_kind,
       access_mode, result_type, template_hash, reading, template, retention_days)
    SELECT 1, 1, 1, n, now(), now(), 'feature:' || n, 'traffic.speed', 'demo', 'feature',
           'bulk', 'quantity', 'h', jsonb_build_object('id', 'r' || n), '{"namespace":"demo"}', 2
      FROM unnest(ARRAY[2, 9, 10, 9007199254740993, 9007199254740994]::bigint[]) AS ids(n)`;
  await db.sql`
    UPDATE conditions.observation_latest
       SET template = '{"namespace":"demo","class":"observation","kind":"observation","domain":"roads",
         "property":"traffic.speed","subject":{"kind":"feature","featureId":"oc:feature:demo:2"},
         "provenance":{"origin":"feed","accessMode":"bulk","sourceId":"demo"}}'
     WHERE series_id = 2`;
  await db.sql`
    INSERT INTO conditions.observation_descriptor (id, series_id, template_hash, receipt_id, template)
    SELECT 1, series_id, template_hash, 'unknown', template FROM conditions.observation_latest WHERE series_id = 2`;
  // These readings predate the change to two days of raw retention.
  await db.sql`CREATE TABLE conditions.observation_r1 PARTITION OF conditions.observation FOR VALUES IN (1)`;
  await db.sql`
    INSERT INTO conditions.observation
      (descriptor_id, series_id, phenomenon_start, fetched_at, recorded_at, retention_days, temporality, aggregation, value_num)
    SELECT 1, 2, t, t, t, 1, 'live', 'instant', n
      FROM generate_series('2026-10-01 12:01Z'::timestamptz, '2026-10-01 12:21Z', '1 minute')
           WITH ORDINALITY AS readings(t, n)`;
  await db.sql`
    INSERT INTO conditions.observation_rollup_daily (series_id, day_utc, sample_count, min, max, mean)
    SELECT 2, DATE '2026-10-01' + n, 1, n, n, n FROM generate_series(0, 3) AS days(n)`;
});

afterAll(async () => {
  await db?.close();
});

it("archives each series once in numeric order, even across a bigint page boundary", async () => {
  const pages = [];
  for await (const page of scanLatestObservations(db.sql, {
    at: new Date().toISOString(),
    pageSize: 2,
  })) {
    pages.push(page.map((record) => String(record["id"]).replace("oc:observation:demo:", "")));
    // Bound a broken cursor that keeps admitting its last row.
    expect(pages.length).toBeLessThanOrEqual(3);
  }
  expect(pages).toEqual([["r2", "r9"], ["r10", "r9007199254740993"], ["r9007199254740994"]]);
});

async function rawPage(sql: postgres.ISql, changeOnly: boolean) {
  const to = new Date("2026-10-01T12:21Z");
  const result = await readSeries(runnerFor(sql), speedRegistry(changeOnly), selector, {
    from: new Date("2026-10-01T12:00Z"),
    to,
    now: to,
    limit: 20,
  });
  if (result.status !== "found" || !result.records) throw new Error("Missing history");
  expect(result.next).toBeNull();
  expect(result.records).toHaveLength(20);
  return result.records;
}

it("reads ordinary history without probing the partition again for every reading", async () => {
  await db.sql.begin(async (tx) => {
    const records = await rawPage(tx, false);
    for (const record of records) expect(record).not.toHaveProperty("validUntil");
    // Allow planning probes, but a correlated lookup adds at least one scan per reading.
    const [stats] = await tx<{ scans: number }[]>`
      SELECT (seq_scan + idx_scan)::int AS scans FROM pg_stat_xact_user_tables
      WHERE relid = 'conditions.observation_r1'::regclass`;
    expect(stats?.scans).toBeGreaterThan(0);
    expect(stats?.scans).toBeLessThan(records.length);
  });
});

it("uses the next change even beyond the requested window for a change-only property", async () => {
  const records = await rawPage(db.sql, true);
  expect(records[0]).toMatchObject({
    result: { value: 1 },
    validUntil: "2026-10-01T12:02:00.000Z",
  });
  expect(records.at(-1)).toMatchObject({
    result: { value: 20 },
    validUntil: "2026-10-01T12:21:00.000Z",
  });
});

it("filters daily UTC bucket starts against unaligned bounds and resumes west of UTC", async () => {
  await db.sql.begin(async (tx) => {
    await tx`SET LOCAL TIME ZONE 'America/New_York'`;
    const runner = runnerFor(tx);
    const registry = speedRegistry(false);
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
      next: expect.any(String),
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

it("pages once per raw key across submillisecond starts, issues and retention classes", async () => {
  await db.sql.begin(async (tx) => {
    await tx`SET LOCAL TIME ZONE 'America/New_York'`;
    await tx`CREATE TABLE conditions.observation_r2 PARTITION OF conditions.observation FOR VALUES IN (2)`;
    await tx`
      INSERT INTO conditions.observation
        (descriptor_id, series_id, phenomenon_start, issued_at, fetched_at, recorded_at, retention_days, temporality, aggregation, value_num)
      SELECT 1, 2, t::timestamptz, i::timestamptz, now(), now(), d, 'live', 'instant', v
        FROM (VALUES
          ('2026-10-01 12:22:00.123400Z', '-infinity', 1, 41),
          ('2026-10-01 12:22:00.123400Z', '-infinity', 2, 42),
          ('2026-10-01 12:22:00.123400Z', '2026-10-01 10:00:00.000005Z', 2, 43),
          ('2026-10-01 12:22:00.123400Z', '2026-10-01 10:00:00.000006Z', 1, 44),
          ('2026-10-01 12:22:00.123401Z', '-infinity', 2, 45)
        ) readings(t,i,d,v)`;
    const from = new Date("2026-10-01T12:22Z");
    const to = new Date("2026-10-01T12:23Z");
    const registry = speedRegistry(false);
    let cursor: string | undefined;
    const values: number[] = [];
    do {
      const page = await readSeries(runnerFor(tx), registry, selector, {
        from,
        to,
        now: to,
        limit: 1,
        cursor,
      });
      if (page.status !== "found" || !page.records) throw new Error("Missing raw page");
      values.push(...page.records.map((r) => (r["result"] as { value: number }).value));
      cursor = page.next ?? undefined;
    } while (cursor && values.length <= 5);
    expect(values).toEqual([41, 42, 43, 44, 45]);
    expect(cursor).toBeUndefined();
  });
});
