import type { CatalogFeed } from "@openconditions/ingest-framework";
import {
  ensureObservationPartitions,
  retentionClasses,
  syncSources,
} from "@openconditions/storage";
import { createTestDatabase, type TestDatabase } from "@openconditions/test-database";
import type postgres from "postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { runJob } from "../authority/auxiliary.js";
import { closeAbandonedAttempts } from "../authority/permit.js";
import { readThrough, runSource, testAuthority } from "./helpers/authority.js";
import {
  fakeLookup,
  interactive,
  LIST_FORMAT,
  onDemandFeed,
  readThroughDeps,
  registry,
  START,
  upstream,
} from "./helpers/on-demand.js";

vi.mock("../domains.js", async (original) =>
  (await import("./helpers/on-demand.js")).mockOnDemandDomain(original),
);
vi.mock("../importers/installed.js", async () =>
  (await import("./helpers/on-demand.js")).mockOnDemandImporters(),
);

let db: TestDatabase;
let sql: postgres.Sql;
/** Whether the database is out of this process's reach. */
let away = false;

beforeAll(async () => {
  db = await createTestDatabase();
  sql = db.sql;
  await ensureObservationPartitions(sql, { classes: retentionClasses(registry), now: START });
}, 120_000);
afterAll(async () => {
  await db?.close();
}, 30_000);
beforeEach(() => {
  away = false;
});

const gone = () =>
  Promise.reject(Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }));

/** The suite's pool, every statement of which fails while the database is away. */
const flaky = (): postgres.Sql =>
  new Proxy(sql, {
    // Called with a name, it only quotes it and asks the database nothing.
    apply: (target, self, args) =>
      away && Array.isArray(args[0]?.raw) ? gone() : Reflect.apply(target as never, self, args),
    get: (target, key) =>
      key === "begin"
        ? (...args: unknown[]) => (away ? gone() : Reflect.apply(target.begin, target, args))
        : Reflect.get(target, key),
  });

const bulk = (operator: string): CatalogFeed => {
  const { onDemand: _, ...feed } = onDemandFeed(operator);
  return Object.assign(onDemandFeed(operator), {
    ...feed,
    format: LIST_FORMAT,
    onDemand: undefined,
    accessMode: "bulk",
    cadenceSec: 900,
    endpoints: { main: { url: `https://example.test/${operator}`, cadenceSec: 900 } },
  }) as CatalogFeed;
};

const outcomes = async (source: string) =>
  (
    await sql<{ outcome: string }[]>`
      SELECT outcome FROM conditions.source_poll_attempt WHERE source = ${source} ORDER BY id`
  ).map((r) => r.outcome);

describe("work whose end could not be stored", () => {
  /** Runs a job of `name`; with `loses` the database goes away before it ends. */
  const job = async (name: `@${string}`, loses = false) => {
    const pool = flaky();
    const authority = await testAuthority(sql);
    return runJob(
      { sql: pool, authority: { ...authority, store: pool }, fetch },
      { name },
      async () => {
        away = loses;
        return "ran";
      },
    ).catch((err: Error) => `failed: ${err.message}`);
  };

  it("does not keep a job out of its next run", async () => {
    expect(await job("@road-graph", true)).toBe("failed: read ECONNRESET");
    away = false;
    expect(await outcomes("@road-graph")).toEqual(["running"]);
    expect(await job("@road-graph")).toBe("ran");
    expect(await outcomes("@road-graph")).toEqual(["superseded", "changed"]);
  });

  it("is closed by the process's own maintenance while nobody asks for the job again", async () => {
    await job("@osm-maxspeed", true);
    away = false;
    expect(await closeAbandonedAttempts(sql)).toBe(1);
    expect(await outcomes("@osm-maxspeed")).toEqual(["superseded"]);
    expect(await closeAbandonedAttempts(sql)).toBe(0);
  });

  it("does not keep a cell busy", async () => {
    const feed = onDemandFeed("stuck-cell");
    const up = upstream();
    const clock = { now: START };
    const pool = flaky();
    const read = (fetch: typeof globalThis.fetch) =>
      readThrough(
        pool,
        { feeds: [feed] },
        {
          bbox: [8, 49, 8.1, 49.1],
          class: "feature",
          kinds: ["fuel_station"],
          ...interactive(feed),
        },
        readThroughDeps(fetch, 3000, { now: () => clock.now }),
      );
    const losing = (async (...args: Parameters<typeof fetch>) => {
      const response = await up.fetch(...args);
      away = true;
      return response;
    }) as typeof fetch;
    expect(await read(losing)).toMatchObject({ partial: true });
    away = false;
    expect(await outcomes(feed.id)).toEqual(["running"]);
    clock.now = new Date(START.getTime() + 3_600_000);
    expect(await read(up.fetch)).toMatchObject({ partial: false });
    expect(await outcomes(feed.id)).toEqual(["superseded", "changed"]);
  });

  it("does not keep a poll out", async () => {
    const feed = bulk("stuck-poll");
    await syncSources(sql, [feed]);
    const pool = flaky();
    const poll = (minute: number, loses: boolean) =>
      runSource(feed, {
        sql: pool,
        now: () => new Date(START.getTime() + minute * 60_000).toISOString(),
        lookup: fakeLookup,
        model: { registry, instanceId: "test.local" },
        fetch: (async () => {
          away = loses;
          return new Response(JSON.stringify([{ id: "a", lon: 8.4, lat: 49.4, e5: "1.799" }]), {
            headers: { "content-type": "application/json" },
          });
        }) as typeof fetch,
      });
    await expect(poll(0, true)).rejects.toThrow("ECONNRESET");
    away = false;
    expect(await poll(20, false)).toMatchObject({ outcome: "changed" });
    expect(await outcomes(feed.id)).toEqual(["superseded", "changed"]);
  });
});
