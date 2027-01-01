import { buildRegistry, kernelModule } from "@openconditions/model";
import {
  createTestDatabase,
  setPermissions,
  type TestDatabase,
} from "@openconditions/test-database";
import type postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MOST_EXAMINED } from "../bounded-page.js";
import { type FeatureQuery, listCanonicalFeatures, listFeatures } from "../features.js";
import { type LatestObservationQuery, listLatestObservations } from "../observations.js";
import type { QueryRunner } from "../query-runner.js";

const registry = buildRegistry([kernelModule]);
const N = 25_000;
const at = new Date();
const later = new Date(at.getTime() + 2 * 3_600_000);

let db: TestDatabase;

beforeAll(async () => {
  db = await createTestDatabase();
  const { sql } = db;
  // A catalogue of many feeds, of which one is polled.
  await sql`
    INSERT INTO conditions.source (id, domain, format, product, access_mode, tier, country,
      operator, license, attribution, cadence_sec, freshness_window_sec)
    SELECT id, 'roads', 'csv', 'flow', 'bulk', 'authoritative', 'AT', 'Demo', 'CC0-1.0', 'Demo', 300, 900
      FROM (SELECT unnest(ARRAY['feed', 'rare']) UNION ALL
            SELECT 'other-' || n FROM generate_series(1, 300) n) listed(id)`;
  await sql`
    INSERT INTO conditions.source_status (source, accepted_finished_at, accepted_cadence_sec,
      accepted_slowest_cadence_sec, accepted_freshness_window_sec, last_success_at)
    VALUES ('feed', ${at.toISOString()}, 300, 300, 900, ${at.toISOString()})`;
  await sql`
    INSERT INTO conditions.feature (publication_version, selection_version, deadline_version,
      id, record, canonical_id, kind, domain, temporality, source_id, source_record_id, origin,
      access_mode, privacy_class, instance_id, revision, recorded_at, content_hash, fetched_at, lifecycle)
    SELECT 1, 1, 1, id, jsonb_build_object('id', id), id, CASE n WHEN ${N} THEN 'last' ELSE 'test' END,
           'roads', 'live', CASE WHEN n % 5000 = 1 THEN 'rare' ELSE 'feed' END, id, 'feed', 'bulk',
           'authoritative', 'local', 1, now(), 'h', now(), 'operational'
      FROM (SELECT n, 'r' || lpad(n::text, 5, '0') AS id FROM generate_series(1, ${N}::int) n) numbered`;
  await sql`
    INSERT INTO conditions.feature_canonical (canonical_feature_id, survivor_id, member_ids, computed_at)
    SELECT id, id, ARRAY[id], now() FROM conditions.feature`;
  await sql`
    INSERT INTO conditions.observation_latest (publication_version, selection_version, deadline_version,
      series_id, effective_from, since_at, subject_key, property, source_id, subject_kind, access_mode,
      result_type, template_hash, reading, template)
    SELECT 1, 1, 1, n, ${at.toISOString()}::timestamptz + CASE n WHEN ${N} THEN interval '3 hours' ELSE interval '0' END,
           now(), 'feature:' || n, 'traffic.speed', CASE WHEN n % 5000 = 1 THEN 'crowd' ELSE 'feed' END,
           'feature', 'bulk', 'quantity', 'h',
           jsonb_build_object('id', 'r' || n, 'quality', CASE n WHEN ${N} THEN '{"confidence":0.9}'::jsonb
             ELSE '{"confidence":0.1}'::jsonb END),
           jsonb_build_object('namespace', 'test', 'provenance',
             jsonb_build_object('origin', CASE WHEN n = ${N} THEN 'derived' WHEN n % 5000 = 1 THEN 'crowd' ELSE 'feed' END))
      FROM generate_series(1, ${N}::int) n`;
  for (const table of [
    "source",
    "source_status",
    "feature",
    "feature_canonical",
    "observation_latest",
  ]) {
    await sql.unsafe(`VACUUM ANALYZE conditions.${table}`);
  }
}, 60_000);

afterAll(async () => {
  await db?.close();
});

/** What `read` gives, the statements it took and how many stored rows they visited. */
async function watched<T>(
  table: string,
  read: (runner: QueryRunner) => Promise<T>,
  first: (tx: postgres.ISql, query: string, params: unknown[]) => Promise<void> = async () => {},
) {
  return db.sql.begin(async (tx: postgres.TransactionSql) => {
    const visits = async () => {
      const [stats] = await tx<{ n: number }[]>`
        SELECT (seq_tup_read + idx_tup_fetch)::int AS n FROM pg_stat_xact_user_tables
         WHERE relid = ${`conditions.${table}`}::regclass`;
      return stats!.n;
    };
    const statements: string[] = [];
    const before = await visits();
    const result = await read({
      execute: async <R>(query: string, params: unknown[] = []) => {
        statements.push(query);
        await first(tx, query, params);
        return (await tx.unsafe(query, params as never)) as R;
      },
    });
    return { result, statements, visits: (await visits()) - before };
  });
}

const readings = (q: Partial<LatestObservationQuery>) =>
  watched("observation_latest", (runner) =>
    listLatestObservations(runner, registry, { scope: "operator", at, limit: 5, ...q }),
  );
const clusters = (q: Partial<FeatureQuery>) =>
  watched("feature_canonical", (runner) =>
    listCanonicalFeatures(runner, { scope: "operator", at, limit: 5, ...q }),
  );

describe("current readings by what no index finds", () => {
  it.each([
    ["an origin", { origins: ["derived"] }],
    ["a start", { since: new Date(at.getTime() + 3_600_000) }],
    ["a confidence", { minConfidence: "high" }],
  ] satisfies [string, Partial<LatestObservationQuery>][])(
    "stops a search by %s after its share of the table, and goes on from there",
    async (_, filter) => {
      const first = await readings(filter);
      expect(first.result.records).toEqual([]);
      expect(Number(first.result.next)).toBe(MOST_EXAMINED);
      // A look at a few rows, the walk, and the two places they end at.
      expect(first.visits).toBeLessThan(2 * MOST_EXAMINED + 100);
      const second = await readings({ ...filter, cursor: first.result.next! });
      expect(second.result).toMatchObject({ records: [{ id: `oc:observation:test:r${N}` }] });
      expect(second.result.next).toBeNull();
    },
  );

  it("finds the crowd's by their source, which an index serves", async () => {
    const { result, visits } = await readings({ origins: ["crowd"] });
    expect(result.records).toHaveLength(5);
    expect(result.next).toBeNull();
    expect(visits).toBeLessThan(30);
    const other = await readings({ origins: ["crowd"], sources: ["feed"] });
    expect(other).toMatchObject({ result: { records: [], next: null }, visits: 0 });
  });

  it("stops as soon among readings their source no longer carries", async () => {
    const first = await readings({ at: later });
    // What the crowd reported goes by no poll.
    expect(first.result.records).toHaveLength(4);
    expect(Number(first.result.next)).toBe(MOST_EXAMINED);
    expect(first.visits).toBeLessThan(2 * MOST_EXAMINED + 100);
  });
});

describe("canonical features", () => {
  it("finds the clusters of a few features from their side, on every page", async () => {
    const pages = [await clusters({ sources: ["rare"], limit: 2 })];
    pages.push(await clusters({ sources: ["rare"], limit: 2, cursor: pages[0]!.result.next! }));
    pages.push(await clusters({ kinds: ["last"] }));
    expect(
      pages.map(({ result }) => [result.clusters.map((c) => c.canonicalFeatureId), result.next]),
    ).toEqual([
      [["r00001", "r05001"], "r05001"],
      [["r10001", "r15001"], "r15001"],
      [[`r${N}`], null],
    ]);
    for (const { visits } of pages) expect(visits).toBeLessThan(100);
  });

  it("stops a search that finds nothing after its share of the clusters", async () => {
    const first = await clusters({ origins: ["crowd"] });
    expect(first.result).toEqual({ clusters: [], next: `r${MOST_EXAMINED}` });
    expect(await clusters({ origins: ["crowd"], cursor: first.result.next! })).toMatchObject({
      result: { clusters: [], next: null },
    });
  });

  it("does the same for the features themselves", async () => {
    const features = (q: Partial<FeatureQuery>) =>
      watched("feature", (runner) =>
        listFeatures(runner, { scope: "operator", at, limit: 5, ...q }),
      );
    const first = await features({ origins: ["crowd"] });
    expect(first.result).toEqual({ records: [], next: `r${MOST_EXAMINED}` });
    const { result, visits } = await features({ kinds: ["last"] });
    expect(result.records).toEqual([{ id: `r${N}` }]);
    expect(visits).toBeLessThan(100);
  });
});

describe("canonical features where one feed brought them all, and no other is polled", () => {
  // PostgreSQL then takes the clause on lapsed sources to leave a single feature.
  beforeAll(async () => {
    await setPermissions(db.sql, "feed", { display: "yes", redistribute: "yes" });
    await db.sql`UPDATE conditions.feature SET source_id = 'feed'`;
    for (const table of ["feature", "source"])
      await db.sql.unsafe(`VACUUM ANALYZE conditions.${table}`);
  }, 60_000);

  /** Where a plan compares members while it joins, each feature with each cluster. */
  const memberJoins = async (tx: postgres.ISql, query: string, params: unknown[]) => {
    const plan = await tx.unsafe(`EXPLAIN (FORMAT JSON) ${query}`, params as never);
    return JSON.stringify(plan).match(/"Join Filter":"[^"]*member_ids[^"]*"/g) ?? [];
  };

  it.each([
    ["the operator's", { scope: "operator" }],
    ["the public's", { scope: "public" }],
    ["a domain's", { scope: "public", domain: "roads" }],
    ["a kind's", { scope: "public", kinds: ["test"] }],
    ["a later page of the public's", { scope: "public", cursor: "r00100" }],
  ] satisfies [string, Pick<FeatureQuery, "scope"> & Partial<FeatureQuery>][])(
    "looks each member of %s clusters up by its id",
    async (_, q) => {
      const { result, statements, visits } = await watched(
        "feature_canonical",
        (runner) => listCanonicalFeatures(runner, { at, limit: 5, ...q }),
        // Before it runs: the wrong plan takes minutes.
        async (tx, query, params) => expect(await memberJoins(tx, query, params)).toEqual([]),
      );
      expect(statements).toHaveLength(1);
      expect(result.clusters).toHaveLength(5);
      expect(visits).toBeLessThan(40);
    },
  );
});
