import { createTestDatabase, type TestDatabase } from "@openconditions/test-database";
import type postgres from "postgres";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { listCanonicalFeatures } from "../features.js";
import type { QueryRunner } from "../query-runner.js";

/**
 * A national register's worth of charging sites, initially one per cluster,
 * on a grid of 300 × 200 points 0.01° apart from 5°E 47°N. A city box holds a
 * few hundred of them.
 */
const COLUMNS = 300;
const ROWS = 200;
const BOX: [number, number, number, number] = [6.0, 48.0, 6.2, 48.1];

let db: TestDatabase;
let sql: postgres.Sql;
const statements: { query: string; params: unknown[] }[] = [];
let runner: QueryRunner;

beforeAll(async () => {
  db = await createTestDatabase({ pool: { max: 2, onnotice: () => {} } });
  sql = db.sql;
  runner = {
    execute: async <T>(query: string, params: unknown[] = []) => {
      statements.push({ query, params });
      return (await sql.unsafe(query, params as never)) as T;
    },
  };
  await sql`
    INSERT INTO conditions.feature (publication_version, selection_version, deadline_version,
        id, record, canonical_id, kind, domain, temporality,
      source_id, source_record_id, origin, access_mode, privacy_class, instance_id, revision,
      recorded_at, content_hash, fetched_at, lifecycle, geom)
    SELECT 1, 1, 1, 'oc:feature:de-register:' || n, jsonb_build_object('id', 'oc:feature:de-register:' || n),
           'oc:feature:de-register:' || n, 'charging_site', 'charging', 'static', 'de-register',
           n::text, 'feed', 'bulk', 'authoritative', 'local', 1, now(), 'h', now(), 'operational',
           ST_SetSRID(ST_MakePoint(5 + (n % ${COLUMNS}) * 0.01, 47 + (n / ${COLUMNS}) * 0.01), 4326)
      FROM generate_series(0, ${COLUMNS * ROWS - 1}) AS n`;
  await sql`
    INSERT INTO conditions.feature_canonical
      (canonical_feature_id, survivor_id, member_ids, components, computed_at)
    SELECT 'oc:feature:local:' || lpad(n::text, 6, '0'), 'oc:feature:de-register:' || n,
           ARRAY['oc:feature:de-register:' || n], '[]'::jsonb, now()
      FROM generate_series(0, ${COLUMNS * ROWS - 1}) AS n`;
  // The final eight sites include a cluster whose survivor lies outside
  // the box, one restricted member and two matching members.
  await sql`
    INSERT INTO conditions.source (id, domain, format, product, access_mode, tier, operator,
      license, attribution, restricted, cadence_sec, freshness_window_sec)
    VALUES ('private', 'charging', 'csv', 'sites', 'bulk', 'operator', 'test', 'test', 'test',
            true, 300, 900)`;
  await sql`UPDATE conditions.feature SET source_id = 'private'
             WHERE id IN ('oc:feature:de-register:59992', 'oc:feature:de-register:59996')`;
  await sql`UPDATE conditions.feature SET expires_at = '2026-01-01T00:00:00Z'
             WHERE id = 'oc:feature:de-register:59993'`;
  await sql`UPDATE conditions.feature SET tombstoned_at = now(), tombstone_reason = 'withdrawn'
             WHERE id = 'oc:feature:de-register:59994'`;
  await sql`UPDATE conditions.feature SET geom = ST_SetSRID(ST_Point(20, 60), 4326)
             WHERE id = 'oc:feature:de-register:59995'`;
  await sql`UPDATE conditions.feature_canonical
               SET member_ids = ARRAY['oc:feature:de-register:59995', 'oc:feature:de-register:59996',
                                      'oc:feature:de-register:59997', 'oc:feature:de-register:59998']
             WHERE canonical_feature_id = 'oc:feature:local:059995'`;
  await sql`DELETE FROM conditions.feature_canonical
             WHERE canonical_feature_id BETWEEN 'oc:feature:local:059996' AND 'oc:feature:local:059998'`;
  // As autovacuum leaves a live table: statistics taken, the member index's
  // pending entries merged.
  await sql`VACUUM ANALYZE conditions.feature`;
  await sql`VACUUM ANALYZE conditions.feature_canonical`;
}, 180_000);

afterAll(async () => {
  await db?.close();
});

/** Every plan node of an `EXPLAIN (FORMAT JSON)` plan. */
function nodesOf(plan: Record<string, unknown>): Record<string, unknown>[] {
  const children = (plan["Plans"] as Record<string, unknown>[] | undefined) ?? [];
  return [plan, ...children.flatMap(nodesOf)];
}

/** The plan of the last read of this instance's own view; the peers' features are asked for apart. */
async function lastPlan() {
  const lastStatement = statements.filter((s) => !s.query.includes("peer_features")).at(-1);
  if (!lastStatement) throw new Error("expected a recorded SQL statement");
  const { query, params } = lastStatement;
  const rows = (await sql.unsafe(`EXPLAIN (ANALYZE, FORMAT JSON) ${query}`, params as never)) as {
    "QUERY PLAN": { Plan: Record<string, unknown> }[];
  }[];
  const plan = rows[0]?.["QUERY PLAN"][0]?.Plan;
  if (!plan) throw new Error("expected EXPLAIN plan");
  return nodesOf(plan);
}

describe("canonical view in a box", () => {
  test("stops a dense page after finding the lookahead cluster in id order", async () => {
    const page = await listCanonicalFeatures(runner, {
      scope: "public",
      bbox: [4, 46, 16, 56],
      cursor: "oc:feature:local:030000",
      limit: 100,
    });
    expect(page.clusters).toHaveLength(100);
    expect(page.clusters[0]?.canonicalFeatureId).toBe("oc:feature:local:030001");
    expect(page.next).toBe("oc:feature:local:030100");

    const nodes = await lastPlan();
    // A lookup for every feature in the box would visit the entire register.
    const lookups = nodes.filter((n) => n["Index Name"] === "feature_canonical_member_ids_idx");
    expect(lookups.map((n) => n["Actual Loops"])).toEqual([0]);
  });

  test("finds the next page even when the lookahead lies beyond a gap in cluster ids", async () => {
    // Only the last five columns match. The next row starts with 295 misses.
    const page = await listCanonicalFeatures(runner, {
      scope: "operator",
      bbox: [7.95, 46, 16, 56],
      cursor: "oc:feature:local:000294",
      limit: 5,
    });
    expect(page.clusters.map((c) => c.canonicalFeatureId)).toEqual([
      "oc:feature:local:000295",
      "oc:feature:local:000296",
      "oc:feature:local:000297",
      "oc:feature:local:000298",
      "oc:feature:local:000299",
    ]);
    expect(page.next).toBe("oc:feature:local:000299");
  });

  test("stops probing a wide box with few matching clusters", async () => {
    const page = await listCanonicalFeatures(runner, {
      scope: "operator",
      bbox: [7.95, 46, 16, 56],
      limit: 100,
    });
    expect(page.clusters[0]?.canonicalFeatureId).toBe("oc:feature:local:000295");
    expect(page.next).toBe("oc:feature:local:005999");
    const nodes = await lastPlan();
    const reads = nodes
      .filter((n) => n["Index Name"] === "feature_pkey")
      .reduce((sum, n) => sum + Number(n["Actual Loops"]), 0);
    // At most eight member checks plus hydration of the page and lookahead.
    expect(reads).toBeLessThanOrEqual(109);
  });

  test("counts a cluster once and keeps all visible live members on the final page", async () => {
    const page = await listCanonicalFeatures(runner, {
      scope: "public",
      at: new Date("2026-01-01T00:00:00Z"),
      bbox: [4, 46, 16, 56],
      cursor: "oc:feature:local:059991",
      limit: 2,
    });
    expect(page.clusters.map((c) => c.canonicalFeatureId)).toEqual([
      "oc:feature:local:059995",
      "oc:feature:local:059999",
    ]);
    expect(page.clusters[0]?.members).toEqual([
      { id: "oc:feature:de-register:59995" },
      { id: "oc:feature:de-register:59997" },
      { id: "oc:feature:de-register:59998" },
    ]);
    expect(page.next).toBeNull();
  });

  test("looks each boxed feature's cluster up by member, not by testing every cluster", async () => {
    const page = await listCanonicalFeatures(runner, {
      scope: "operator",
      bbox: BOX,
      kinds: ["charging_site"],
      limit: 400,
    });
    // 21 columns × 11 rows of the grid lie in the box (edges included).
    expect(page.clusters).toHaveLength(231);
    expect(page.next).toBeNull();

    const nodes = await lastPlan();
    // A cluster found by member reads the member index; a member test as a
    // join filter walks every cluster of the view for each boxed feature.
    expect(nodes.some((n) => n["Index Name"] === "feature_canonical_member_ids_idx")).toBe(true);
    expect(nodes.filter((n) => String(n["Join Filter"] ?? "").includes("member_ids"))).toEqual([]);
  });
});
