import { createTestDatabase, type TestDatabase } from "@openconditions/test-database";
import type postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { listFeatures } from "../features.js";
import { listOffers } from "../offers.js";
import type { QueryRunner } from "../query-runner.js";
import { listSituations } from "../situations.js";

let db: TestDatabase;
const at = new Date("2026-10-10T00:00:00Z");

beforeAll(async () => {
  db = await createTestDatabase();
  // After 4,000 unrelated records, an uncatalogued feed (z) and a restricted
  // one (a) alternate. The second record of z expires exactly at the read.
  await db.sql`
    INSERT INTO conditions.source (id, domain, format, product, access_mode, tier, country,
      operator, license, attribution, cadence_sec, freshness_window_sec)
    VALUES ('a', 'roads', 'csv', 'flow', 'bulk', 'authoritative', 'AT', 'Demo', 'CC0-1.0',
            'Demo', 300, 900)`;
  for (const [table, columns, values] of [
    ["feature", "lifecycle", "'operational'"],
    ["offer", "subject_class, subject_id, currency", "'feature', 'site', 'EUR'"],
    [
      "situation",
      "severity, certainty, planned, validity_status, evidence_state",
      "'major', 'observed', false, 'active', 'corroborated'",
    ],
  ]) {
    await db.sql.unsafe(
      `
      INSERT INTO conditions.${table} (publication_version, selection_version, deadline_version,
        id, record, canonical_id, kind, domain, temporality,
        source_id, source_record_id, origin, access_mode, privacy_class, instance_id, revision,
        recorded_at, content_hash, fetched_at, expires_at, ${columns})
      SELECT 1, 1, 1, 'r' || n, jsonb_build_object('id', 'r' || n), 'r' || n, 'test', 'roads', 'live',
             CASE WHEN n < 5000 THEN 'other' WHEN n % 2 = 0 THEN 'z' ELSE 'a' END,
             n::text, 'feed', 'bulk', 'authoritative', 'local', 1, now(), 'h', now(),
             CASE WHEN n = 5002 THEN $1::timestamptz END, ${values}
        FROM generate_series(1000, 5999) n`,
      [at.toISOString()],
    );
    await db.sql.unsafe(`ANALYZE conditions.${table}`);
  }
});

afterAll(async () => {
  await db?.close();
});

describe.each([
  { table: "situation", list: listSituations },
  { table: "feature", list: listFeatures },
  { table: "offer", list: listOffers },
])("$table pages", ({ table, list }) => {
  type Options = Partial<Parameters<typeof list>[1]>;

  async function page(sql: postgres.ISql, options: Options) {
    let statement = "";
    const runner: QueryRunner = {
      execute: async <T>(query: string, params?: unknown[]) => {
        // The page of this instance's own records, and not what is read of peers after it.
        if (!query.includes("conditions.peer_")) statement ||= query;
        return (await sql.unsafe(query, params as never)) as T;
      },
    };
    const result = await list(runner, { scope: "public", at, limit: 2, ...options });
    return { ...result, ids: result.records.map((r) => r["id"]), statement };
  }

  it("pages a late source without scanning the preceding records", async () => {
    await db.sql.begin(async (tx) => {
      const sources = ["z"];
      const first = await page(tx, { sources });
      expect(first).toMatchObject({ ids: ["r5000", "r5004"], next: "r5004" });
      if (table === "situation") {
        expect(first.records[0]?.["evidence"]).toMatchObject({ state: "corroborated" });
      }
      expect(await page(tx, { sources, cursor: first.next! })).toMatchObject({
        ids: ["r5006", "r5008"],
        next: "r5008",
      });
      // Count visits for both pages, including lookahead and the expired row.
      const [stats] = await tx<{ visits: number }[]>`
        SELECT (seq_tup_read + idx_tup_fetch)::int AS visits FROM pg_stat_xact_user_tables
        WHERE relid = ${`conditions.${table}`}::regclass`;
      expect(stats?.visits).toBeGreaterThanOrEqual(7);
      expect(stats?.visits).toBeLessThan(20);
    });
  });

  it("withholds restricted records in public and keeps global id order across feeds", async () => {
    expect(await page(db.sql, { sources: ["a"] })).toMatchObject({ records: [], next: null });
    expect(await page(db.sql, { scope: "operator" })).toMatchObject({
      ids: ["r1000", "r1001"],
      next: "r1001",
    });
    const options = { scope: "operator", sources: ["a", "z"] } as const;
    expect(await page(db.sql, options)).toMatchObject({ ids: ["r5000", "r5001"], next: "r5001" });
    expect(await page(db.sql, { ...options, cursor: "r5997" })).toMatchObject({
      ids: ["r5998", "r5999"],
      next: null,
    });
  });

  it("withholds even an operator's page while a source removal is pending", async () => {
    await db.sql.begin(async (tx) => {
      const options = { scope: "operator", sources: ["a"] } as const;
      await tx`UPDATE conditions.source SET pending_removal = '{"situations":true}' WHERE id = 'a'`;
      expect(await page(tx, options)).toMatchObject({ ids: [], next: null });
      await tx`UPDATE conditions.source SET pending_removal = NULL WHERE id = 'a'`;
      expect(await page(tx, options)).toMatchObject({ ids: ["r5001", "r5003"], next: "r5003" });
    });
  });

  it("keeps id-only ordering with additional filters", async () => {
    const filters: Options[] = [
      { bbox: [5, 47, 15, 48] },
      { kinds: ["test"] },
      { types: ["test"] },
      { domain: "roads" },
      { origins: ["feed"] },
    ];
    if (table !== "feature") filters.push({ horizonDays: 0 });
    if (table === "situation") {
      filters.push(
        { excludeKinds: ["alert"] },
        { subtypes: ["test"] },
        { minSeverity: "minor" },
        { from: new Date(0), to: at },
        { simplify: 0.1 },
      );
    }
    for (const filter of filters) {
      const { statement } = await page(db.sql, { sources: ["z"], ...filter });
      expect(statement).toMatch(/ORDER BY \w\.id\s+LIMIT/);
    }
  });
});
