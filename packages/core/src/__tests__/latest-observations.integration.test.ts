import { buildRegistry, kernelModule } from "@openconditions/model";
import { createTestDatabase, type TestDatabase } from "@openconditions/test-database";
import type postgres from "postgres";
import { afterAll, beforeAll, expect, it } from "vitest";
import { type LatestObservationQuery, listLatestObservations } from "../observations.js";
import type { QueryRunner } from "../query-runner.js";

const registry = buildRegistry([kernelModule]);
let db: TestDatabase;

beforeAll(async () => {
  db = await createTestDatabase();
  // Two interleaved feeds start after 4,000 unrelated series. Their first
  // page crosses a digit boundary so ordering the text cursor would fail.
  await db.sql`
    INSERT INTO conditions.observation_latest
      (publication_version, selection_version, deadline_version,
        series_id, effective_from, since_at, subject_key, property, source_id, subject_kind,
       access_mode, result_type, template_hash, reading, template)
    SELECT 1, 1, 1, n, now(), now(), 'feature:' || n, 'traffic.speed',
           CASE WHEN n < 9998 THEN 'other' WHEN n % 2 = 0 THEN 'z' ELSE 'a' END,
           'feature', 'bulk', 'quantity', 'h', jsonb_build_object('id', 'r' || n), '{"namespace":"test"}'
      FROM generate_series(5998, 10997) n`;
  await db.sql`ANALYZE conditions.observation_latest`;
});

afterAll(async () => {
  await db?.close();
});

async function page(sql: postgres.ISql, options: Partial<LatestObservationQuery>) {
  const statements: string[] = [];
  const runner: QueryRunner = {
    execute: async <T>(query: string, params?: unknown[]) => {
      statements.push(query);
      return (await sql.unsafe(query, params as never)) as T;
    },
  };
  const result = await listLatestObservations(runner, registry, {
    scope: "public",
    limit: 2,
    ...options,
  });
  const ids = result.records.map((r) => String(r["id"]).replace("oc:observation:test:", ""));
  return { ids, next: result.next, statements };
}

it("reads a page from one late feed without scanning the preceding feeds", async () => {
  await db.sql.begin(async (tx) => {
    const sources = ["z"];
    const first = await page(tx, { sources });
    expect(first).toMatchObject({ ids: ["r9998", "r10000"], next: "10000" });
    expect(await page(tx, { sources, cursor: first.next! })).toMatchObject({
      ids: ["r10002", "r10004"],
      next: "10004",
    });
    // Two pages plus one lookahead each. Count this transaction's heap
    // visits so this check is independent of wall time and plan node names.
    const [stats] = await tx<{ visits: number }[]>`
      SELECT (seq_tup_read + idx_tup_fetch)::int AS visits FROM pg_stat_xact_user_tables
      WHERE relid = 'conditions.observation_latest'::regclass`;
    expect(stats?.visits).toBeGreaterThanOrEqual(6);
    expect(stats?.visits).toBeLessThan(20);
  });
});

it("keeps global series order across feeds and resumes at the last returned series", async () => {
  const sources = ["a", "z"];
  const first = await page(db.sql, { sources });
  expect(first).toMatchObject({ ids: ["r9998", "r9999"], next: "9999" });
  expect(await page(db.sql, { sources, cursor: first.next! })).toMatchObject({
    ids: ["r10000", "r10001"],
    next: "10001",
  });
});

it("keeps other feeds visible while one feed has a pending removal", async () => {
  await db.sql.begin(async (tx) => {
    await tx`
      INSERT INTO conditions.source (id, domain, format, product, access_mode, tier, country,
        operator, license, attribution, cadence_sec, freshness_window_sec, pending_removal)
      VALUES ('a', 'roads', 'csv', 'flow', 'bulk', 'authoritative', 'AT', 'Demo', 'CC0-1.0',
              'Demo', 300, 900, '{"properties":["traffic.speed"]}')`;
    const options = { scope: "operator", sources: ["a", "z"] } as const;
    expect(await page(tx, options)).toMatchObject({ ids: ["r9998", "r10000"], next: "10000" });
    await tx`DELETE FROM conditions.source WHERE id = 'a'`;
  });
});

it("keeps the series-only order when another index can narrow the source", async () => {
  const filters: Partial<LatestObservationQuery>[] = [
    { bbox: [5, 47, 15, 48] },
    { properties: ["traffic.speed"] },
    { domain: "roads" },
    { since: new Date(0) },
  ];
  for (const filter of filters) {
    const { statements } = await page(db.sql, { sources: ["z"], ...filter });
    // This instance's own readings; the peers' are asked for apart.
    expect(statements[0]).toMatch(/ORDER BY l\.series_id\s+LIMIT/);
  }
});
