import { createTestDatabase, type TestDatabase } from "@openconditions/test-database";
import postgres from "postgres";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { type SnapshotDrafts, writeSnapshot } from "../write-records.js";
import { FETCHED_AT } from "./drafts.js";
import { registry } from "./facility-fixtures.js";

type Rec = Record<string, unknown>;

/** Under the largest batch, so that size writes each table in one statement: the reference. */
const SITES = 900;
/** Above the largest batch, so even that size takes several statements. */
const MANY = 1_250;
const LATER = "2026-10-01T10:05:00.000Z";

/**
 * A charging site with two charge points. The same site of two sources has the
 * same place and charge point ids, so the two link into one cluster.
 */
function site(source: string, n: number, over: Rec = {}): Rec {
  const evse = (key: string) => ({
    key,
    kind: "evse",
    externalIds: [{ scheme: "emi3:evse", id: `FRABCE${n}${key}` }],
    details: { kind: "evse", v: 1, uid: key },
  });
  return {
    id: `oc:feature:${source}:${n}`,
    class: "feature",
    kind: "charging_site",
    temporality: "static",
    lifecycle: "operational",
    location: {
      geometry: {
        type: "Point",
        coordinates: [1 + (n % 50) * 0.02, 45 + Math.floor(n / 50) * 0.02],
      },
      extent: "point",
      geometryOrigin: "source",
      fuzziness: "exact",
    },
    components: [evse("1"), evse("2")],
    provenance: {
      origin: "feed",
      sourceId: source,
      sourceFormat: "osm",
      accessMode: "bulk",
      recordId: String(n),
      attribution: { provider: "Test publisher", license: "CC0-1.0" },
      privacy: { class: "authoritative" },
    },
    freshness: { fetchedAt: FETCHED_AT, expiresAt: "2026-10-02T10:00:00.000Z" },
    details: { kind: "charging_site", v: 1 },
    ...over,
  };
}

const sites = (source: string, count: number, over: (n: number) => Rec = () => ({})) =>
  Array.from({ length: count }, (_, i) => site(source, i + 1, over(i + 1)));

let databases: TestDatabase[] = [];

afterEach(() => vi.unstubAllEnvs());
afterAll(async () => {
  await Promise.all(databases.map((d) => d.close()));
  databases = [];
});

const write = (sql: postgres.Sql, source: string, drafts: SnapshotDrafts, now = FETCHED_AT) =>
  writeSnapshot(sql, source, drafts, { registry, instanceId: "local", now, complete: true });

/** The second poll: a third unchanged but for its expiry, a third losing a charge point, some gone. */
const secondPoll = (count: number) =>
  sites("reg", count, (n) =>
    n % 3 === 0
      ? { freshness: { fetchedAt: LATER, expiresAt: "2026-10-03T10:00:00.000Z" } }
      : n % 3 === 1
        ? { components: (site("reg", n)["components"] as Rec[]).slice(0, 1) }
        : {},
  ).slice(0, count - 5);

const TABLES = [
  "feature",
  "feature_revision",
  "feature_component",
  "feature_link",
  "feature_canonical",
];

/** What two sources' polls store at one batch size, and the most rows each statement held. */
async function run(size: string, count: number) {
  vi.stubEnv("OPENCONDITIONS_DB_WRITE_BATCH_SIZE", size);
  const db = await createTestDatabase();
  databases.push(db);
  const largest: Record<string, number> = {};
  const traced = postgres(db.url, {
    max: 1,
    onnotice: () => {},
    debug: (_connection, query, parameters) => {
      const table = /(?:INSERT INTO|UPDATE|DELETE FROM) conditions\.(\w+)/.exec(query)?.[1];
      if (table === undefined || !query.includes("jsonb_to_recordset")) return;
      const rows = parameters
        .filter((p): p is string => typeof p === "string" && p.startsWith("[{"))
        .map((p) => (JSON.parse(p) as unknown[]).length);
      largest[table] = Math.max(largest[table] ?? 0, ...rows);
    },
  });
  try {
    const summaries = [
      await write(traced, "osm", { features: sites("osm", count) }),
      await write(traced, "reg", { features: sites("reg", count) }),
      await write(traced, "reg", { features: secondPoll(count) }, LATER),
    ].map(({ counts, rejected, changed }) => ({ counts, rejected, changed }));
    const stored: Record<string, unknown> = {};
    for (const table of TABLES) {
      const [row] = await db.sql.unsafe(
        // `created_at` is the server's clock, not the poll's.
        `SELECT count(*)::int AS rows, md5(string_agg(t.row, E'\\n' ORDER BY t.row)) AS digest
           FROM (SELECT (to_jsonb(r) - 'created_at')::text AS row FROM conditions.${table} r) t`,
      );
      stored[table] = row;
    }
    return { summaries, stored, largest };
  } finally {
    await traced.end();
  }
}

describe("a large write at different batch sizes", () => {
  let whole: Awaited<ReturnType<typeof run>>;
  beforeAll(async () => {
    whole = await run("", SITES);
  }, 120_000);

  it("writes every table in one statement when its rows fit a batch", () => {
    expect(whole.summaries.every((s) => s.rejected.length === 0)).toBe(true);
    expect(whole.summaries[2]!.counts.feature).toMatchObject({ withdrawn: 5 });
    for (const table of ["feature", "feature_revision", "feature_link", "feature_canonical"]) {
      expect(whole.largest[table], table).toBeGreaterThanOrEqual(SITES - 5);
    }
  });

  it.each(["100", "7"])(
    'stores the same rows with batches of "%s", none larger',
    async (size) => {
      const batched = await run(size, SITES);
      expect(batched.summaries).toEqual(whole.summaries);
      expect(batched.stored).toEqual(whole.stored);
      expect(Object.keys(batched.largest).sort()).toEqual(Object.keys(whole.largest).sort());
      for (const [table, rows] of Object.entries(batched.largest)) {
        expect(rows, table).toBeLessThanOrEqual(Number(size));
      }
    },
    120_000,
  );

  it("sends at most 1000 rows per statement by default, storing what smaller batches do", async () => {
    const byDefault = await run("", MANY);
    const smaller = await run("100", MANY);
    expect(byDefault.summaries).toEqual(smaller.summaries);
    expect(byDefault.stored).toEqual(smaller.stored);
    for (const table of ["feature", "feature_revision", "feature_link", "feature_canonical"]) {
      expect(byDefault.largest[table], table).toBe(1000);
    }
    expect(Math.max(...Object.values(byDefault.largest))).toBe(1000);
  }, 120_000);

  it("rolls every batch back when a late one fails, leaving the last publication", async () => {
    vi.stubEnv("OPENCONDITIONS_DB_WRITE_BATCH_SIZE", "10");
    const db = await createTestDatabase();
    databases.push(db);
    const first = Array.from({ length: 30 }, (_, i) => site("reg", i + 1));
    await write(db.sql, "reg", { features: first });
    const read = () => db.sql`
      SELECT canonical_feature_id, member_ids, computed_at FROM conditions.feature_canonical
       ORDER BY 1`;
    const before = await read();
    expect(before).toHaveLength(30);
    // The last canonical batch alone breaks this constraint.
    await db.sql`
      ALTER TABLE conditions.feature_canonical ADD CONSTRAINT late_batch
      CHECK (NOT member_ids @> ARRAY['oc:feature:reg:60'])`;
    const next = Array.from({ length: 60 }, (_, i) => site("reg", i + 1));
    await expect(write(db.sql, "reg", { features: next }, LATER)).rejects.toThrow(/late_batch/);
    expect(await read()).toEqual(before);
    const [held] = await db.sql`SELECT count(*)::int AS n FROM conditions.feature`;
    expect(held).toEqual({ n: 30 });
    await db.sql`ALTER TABLE conditions.feature_canonical DROP CONSTRAINT late_batch`;
    await write(db.sql, "reg", { features: next }, LATER);
    expect(await read()).toHaveLength(60);
  }, 60_000);
});
