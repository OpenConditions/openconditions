import { createTestDatabase, type TestDatabase } from "@openconditions/test-database";
import { afterAll, beforeAll, expect, it } from "vitest";
import { type FeatureQuery, listCanonicalFeatures } from "../features.js";
import type { QueryRunner } from "../query-runner.js";

let db: TestDatabase;
const at = new Date("2026-10-10T00:00:00Z");

beforeAll(async () => {
  db = await createTestDatabase();
  await db.sql`
    INSERT INTO conditions.source (id, domain, format, product, access_mode, tier, country,
      operator, license, attribution, cadence_sec, freshness_window_sec)
    VALUES ('private', 'roads', 'csv', 'flow', 'bulk', 'authoritative', 'AT', 'Demo', 'CC0-1.0',
            'Demo', 300, 900)`;
  await db.sql`
    INSERT INTO conditions.feature (publication_version, selection_version, deadline_version,
        id, record, canonical_id, kind, domain, temporality,
      source_id, source_record_id, origin, access_mode, privacy_class, instance_id, revision,
      recorded_at, content_hash, fetched_at, expires_at, tombstoned_at, tombstone_reason, lifecycle)
    SELECT 1, 1, 1, 'r' || n, jsonb_build_object('id', 'r' || n), 'r' || n, 'test', 'roads', 'live',
           CASE WHEN n <= 10000 THEN 'large' WHEN n <= 10006 THEN 'small'
                WHEN n = 10007 THEN 'private' ELSE 'other' END,
           n::text, 'feed', 'bulk', 'authoritative', 'local', 1, now(), 'h', now(),
           CASE WHEN n IN (10005, 10009) THEN ${at.toISOString()}::timestamptz END,
           CASE WHEN n = 10006 THEN now() END, CASE WHEN n = 10006 THEN 'withdrawn' END,
           'operational'
      FROM generate_series(1, 10009) n`;
  // The first clusters of the large source have late member ids. The small
  // source only matches at the end, twice in the same mixed cluster.
  await db.sql`
    INSERT INTO conditions.feature_canonical (canonical_feature_id, survivor_id, member_ids, computed_at)
    SELECT CASE id WHEN 'r9999' THEN 'a' WHEN 'r9998' THEN 'b' ELSE id END,
           id, ARRAY[id], now() FROM conditions.feature WHERE source_id = 'large'
    UNION ALL VALUES
      ('x', 'r10005', ARRAY['r10005'], now()),
      ('y', 'r10006', ARRAY['r10006'], now()),
      ('z1', 'r10008', ARRAY['r10008', 'r10007', 'r10009', 'r10002', 'r10001', 'r10001'], now()),
      ('z2', 'r10004', ARRAY['r10004'], now()),
      ('z3', 'r10003', ARRAY['r10003'], now())`;
  await db.sql`VACUUM ANALYZE conditions.feature`;
  await db.sql`VACUUM ANALYZE conditions.feature_canonical`;
});

afterAll(async () => {
  await db?.close();
});

async function page(source: string, options: Partial<FeatureQuery> = {}) {
  return db.sql.begin(async (tx) => {
    const visits = async () => {
      const [stats] = await tx<{ reads: number; clusters: number }[]>`
        SELECT sum(seq_tup_read + idx_tup_fetch)::int AS reads,
               (sum(seq_tup_read + idx_tup_fetch) FILTER (WHERE relname = 'feature_canonical'))::int AS clusters
          FROM pg_stat_xact_user_tables
         WHERE relid IN ('conditions.feature'::regclass, 'conditions.feature_canonical'::regclass)`;
      return stats!;
    };
    const before = await visits();
    let received = 0;
    const runner: QueryRunner = {
      execute: async <T>(query: string, params?: unknown[]) => {
        if (query.includes("peer_features")) received++;
        return (await tx.unsafe(query, params as never)) as T;
      },
    };
    const result = await listCanonicalFeatures(runner, {
      at,
      scope: "public",
      sources: [source],
      limit: 2,
      ...options,
    });
    // Received features follow this instance's own, so only its last page asks for them.
    expect(received).toBe(result.next === null ? 1 : 0);
    const after = await visits();
    return {
      ...result,
      visits: after.reads - before.reads,
      clusterVisits: after.clusters - before.clusters,
    };
  });
}

it("finds a small source without walking unrelated clusters and pages distinct matches", async () => {
  const first = await page("small");
  expect(first).toMatchObject({
    clusters: [
      {
        canonicalFeatureId: "z1",
        survivorId: "r10008",
        members: [{ id: "r10001" }, { id: "r10002" }, { id: "r10008" }],
      },
      { canonicalFeatureId: "z2", members: [{ id: "r10004" }] },
    ],
    next: "z2",
  });
  expect(first.visits).toBeGreaterThan(0);
  expect(first.visits).toBeLessThan(100);
  expect(await page("small", { cursor: first.next! })).toMatchObject({
    clusters: [{ canonicalFeatureId: "z3" }],
    next: null,
  });
});

it("stops early for a small page of a large source", async () => {
  const first = await page("large");
  expect(first).toMatchObject({
    clusters: [
      { canonicalFeatureId: "a", members: [{ id: "r9999" }] },
      { canonicalFeatureId: "b", members: [{ id: "r9998" }] },
    ],
    next: "b",
  });
  expect(first.visits).toBeGreaterThan(0);
  expect(first.visits).toBeLessThan(100);
  // Read two clusters and the lookahead once, in canonical order.
  expect(first.clusterVisits).toBe(3);
});

it("requires a visible match and hydrates every visible live member", async () => {
  expect(await page("private")).toMatchObject({ clusters: [], next: null });
  expect(await page("private", { scope: "operator" })).toMatchObject({
    clusters: [
      {
        canonicalFeatureId: "z1",
        members: [{ id: "r10001" }, { id: "r10002" }, { id: "r10007" }, { id: "r10008" }],
      },
    ],
    next: null,
  });
});
