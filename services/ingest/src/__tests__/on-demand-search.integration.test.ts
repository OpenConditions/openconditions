import { requestLog } from "@openconditions/core/server";
import type { CatalogFeed } from "@openconditions/ingest-framework";
import { ensureObservationPartitions, retentionClasses } from "@openconditions/storage";
import { createTestDatabase, type TestDatabase } from "@openconditions/test-database";
import Fastify from "fastify";
import type postgres from "postgres";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import { registerApiRoutes } from "../api/routes.js";
import { DemandBudget } from "../on-demand/budget.js";
import { Gate } from "../on-demand/gate.js";
import { readThrough } from "../on-demand/read-through.js";
import { InFlight } from "../shutdown.js";
import { approveFeed, testAuthority } from "./helpers/authority.js";
import { onDemandFeed, readThroughDeps, registry, START, upstream } from "./helpers/on-demand.js";

vi.mock("../domains.js", async (importOriginal) => {
  const { mockOnDemandDomain } = await import("./helpers/on-demand.js");
  return mockOnDemandDomain(importOriginal);
});
vi.mock("../importers/installed.js", async () => {
  const { mockOnDemandImporters } = await import("./helpers/on-demand.js");
  return mockOnDemandImporters();
});

let db: TestDatabase;
let sql: postgres.Sql;

beforeAll(async () => {
  db = await createTestDatabase({ pool: { max: 6 } });
  sql = db.sql;
  await ensureObservationPartitions(sql, { classes: retentionClasses(registry), now: START });
}, 120_000);
afterAll(async () => {
  await db?.close();
}, 30_000);

type Area = [number, number, number, number];
const ONE: Area = [8, 49, 8.1, 49.1];
const FOUR: Area = [8, 49, 8.2, 49.2];

/** A search by somebody: over `area`, of every given source, as this process answers it. */
async function searcher(feeds: CatalogFeed[], fetch: typeof globalThis.fetch) {
  for (const feed of feeds) await approveFeed(sql, feed);
  const authority = await testAuthority(sql);
  const inFlight = new InFlight();
  const search = (area: Area, over: Partial<Parameters<typeof readThrough>[3]> = {}) =>
    readThrough(
      sql,
      { feeds },
      { bbox: area, class: "feature", kinds: ["fuel_station"], scope: "public" },
      { ...readThroughDeps(fetch, 5000), authority, inFlight, ...over },
    );
  return { search, inFlight, authority };
}

/** What the database holds of a source's cells. */
async function traces(feed: CatalogFeed) {
  const [row] = await sql<{ cells: number; attempts: number; reservations: number }[]>`
    SELECT (SELECT count(*)::int FROM conditions.on_demand_fetch WHERE source_id = ${feed.id}) AS cells,
           (SELECT count(*)::int FROM conditions.source_poll_attempt WHERE source = ${feed.id}) AS attempts,
           (SELECT count(*)::int FROM conditions.dispatch_reservation WHERE source_id = ${feed.id}) AS reservations`;
  return row!;
}
const NOTHING = { cells: 0, attempts: 0, reservations: 0 };

/** What a reader is told of a source that fell short, with what helps where something does. */
const shortfall = (id: string, reason: string, more: object = {}) => ({
  id,
  complete: false,
  reason,
  ...more,
});

describe("what one search may cost", () => {
  test("one budget covers every source and cell of it, and what it refuses leaves no trace", async () => {
    const feeds = ["cost-a", "cost-b", "cost-c"].map((o) => onDemandFeed(o));
    const up = upstream();
    const { search, inFlight } = await searcher(feeds, up.fetch);
    const coverage = await search(FOUR, { maxRequests: 6 });
    await inFlight.done;
    expect(up.calls).toHaveLength(6);
    expect(coverage?.partial).toBe(true);
    const short = coverage!.sources.filter((s) => !s.complete);
    expect(short.length).toBeGreaterThan(0);
    expect(new Set(short.map((s) => s.reason))).toEqual(new Set(["too_many_cells"]));
    const all = await Promise.all(feeds.map(traces));
    expect(all.reduce((n, t) => n + t.cells, 0)).toBe(6);
    expect(all.reduce((n, t) => n + t.attempts, 0)).toBe(6);
    // What is stored costs nothing: the next search goes on where this one stopped.
    await search(FOUR, { maxRequests: 6 });
    await inFlight.done;
    expect(up.calls).toHaveLength(12);
    expect(await search(FOUR, { maxRequests: 0 })).toMatchObject({ partial: false });
    expect(up.calls).toHaveLength(12);
  });

  test("a redirect is another request of the same search, and blames nobody when none is left", async () => {
    const feed = onDemandFeed("cost-redirect", { requestLimits: { perMinute: 60 } });
    const asked: string[] = [];
    const { search } = await searcher([feed], (async (url: string | URL | Request) => {
      asked.push(String(url));
      return asked.length % 2 === 1
        ? new Response(null, { status: 302, headers: { location: "https://example.test/moved" } })
        : new Response("[]");
    }) as typeof fetch);
    expect(await search(ONE, { maxRequests: 1 })).toEqual({
      partial: true,
      sources: [shortfall(feed.id, "limited", { action: "wait" })],
    });
    expect(asked).toHaveLength(1);
    // Nothing went wrong at the publisher.
    expect(
      await sql`SELECT 1 FROM conditions.source_status WHERE source = ${feed.id}`,
    ).toHaveLength(0);
    expect(await traces(feed)).toEqual({ cells: 1, attempts: 1, reservations: 0 });

    asked.length = 0;
    const later = () => new Date(START.getTime() + 180_000);
    expect(await search(ONE, { maxRequests: 2, now: later })).toMatchObject({ partial: false });
    expect(asked).toHaveLength(2);
    // Each is counted against the source's own limit as well, the one before included.
    const [quota] = await sql<{ spent: number }[]>`
      SELECT sum(d.value::int)::int AS spent
        FROM conditions.on_demand_quota, jsonb_each_text(days) AS d WHERE source_id = ${feed.id}`;
    expect(quota).toEqual({ spent: 3 });
  });

  test("one caller spends its own minute, and nobody else's or a stored answer", async () => {
    const feed = onDemandFeed("cost-callers");
    const up = upstream();
    const { search, inFlight } = await searcher([feed], up.fetch);
    let clock = 0;
    const budget = new DemandBudget({ callerPerMinute: 4, instancePerMinute: 6 }, () => clock);
    const by = (caller: string, area: Area) => search(area, { demand: { budget, caller } });
    await by("a", FOUR);
    await inFlight.done;
    expect(up.calls).toHaveLength(4);
    const elsewhere: Area = [8.3, 49.3, 8.4, 49.4];
    expect(await by("a", elsewhere)).toEqual({
      partial: true,
      sources: [shortfall(feed.id, "limited", { action: "wait", retryAfterSec: 15 })],
    });
    // What is stored costs nothing, whoever reads it and however much they read before.
    expect(await by("a", FOUR)).toMatchObject({ partial: false });
    expect(await by("b", elsewhere)).toMatchObject({ partial: false });
    await inFlight.done;
    // The instance's own minute is spent by everyone together.
    expect(await by("c", [8.5, 49.5, 8.7, 49.6])).toMatchObject({
      partial: true,
      sources: [{ reason: "limited", action: "wait" }],
    });
    clock = 60_000;
    expect(await by("a", [8.5, 49.5, 8.7, 49.6])).toMatchObject({ partial: false });
  });

  test("a read of what is stored never waits for the cells another one writes", async () => {
    const feed = onDemandFeed("cost-turns");
    const up = upstream();
    const { search, inFlight } = await searcher([feed], up.fetch);
    const databaseTurns = new Gate(1);
    let most = 0;
    let now = 0;
    const counted = new Proxy(sql, {
      get(target, name) {
        if (name !== "begin") return Reflect.get(target, name);
        return async (...args: unknown[]) => {
          most = Math.max(most, ++now);
          try {
            return await (target.begin as (...a: unknown[]) => Promise<unknown>)(...args);
          } finally {
            now -= 1;
          }
        };
      },
    });
    const wide = await readThrough(
      counted,
      { feeds: [feed] },
      { bbox: FOUR, class: "feature", kinds: ["fuel_station"], scope: "public" },
      { ...readThroughDeps(up.fetch, 5000), authority: await testAuthority(sql), databaseTurns },
    );
    await inFlight.done;
    expect(wide).toMatchObject({ partial: false });
    expect(up.calls).toHaveLength(4);
    expect(most).toBe(1);
    expect(await search(FOUR)).toMatchObject({ partial: false });
  });

  test("the request log and the public status say nothing of where anybody looked", async () => {
    const feed = onDemandFeed("cost-log");
    const lines: string[] = [];
    const say = (...args: unknown[]) => void lines.push(args.map(String).join(" "));
    const spies = (["warn", "error", "log", "info"] as const).map((level) =>
      vi.spyOn(console, level).mockImplementation(say),
    );
    const app = Fastify({
      logger: { ...requestLog, stream: { write: (line: string) => void lines.push(line) } },
    });
    await approveFeed(sql, feed);
    registerApiRoutes(app, sql, {
      registry,
      now: () => START,
      onDemand: {
        ...readThroughDeps(
          (async () => new Response("no", { status: 500 })) as unknown as typeof fetch,
          5000,
        ),
        authority: await testAuthority(sql),
        catalog: { feeds: [feed] },
        demand: new DemandBudget(),
      },
    });
    try {
      const res = await app.inject({
        url: `/features?kind=fuel_station&source=${feed.id}&bbox=8.4321,49.1234,8.4322,49.1235`,
        remoteAddress: "203.0.113.77",
      });
      expect(res.json()).toMatchObject({
        coverage: { partial: true, sources: [{ reason: "failed", action: "wait" }] },
      });
      expect(res.headers["cache-control"]).toBe("no-store");
      const [status] = await sql<{ last_error: string }[]>`
        SELECT last_error FROM conditions.source_status WHERE source = ${feed.id}`;
      const said = [...lines, status!.last_error].join("\n");
      expect(said).toContain("/features");
      expect(said).toContain(feed.id);
      for (const private_ of ["8.43", "49.12", "bbox", "203.0.113.77", "8.4:49.1"]) {
        expect(said).not.toContain(private_);
      }
    } finally {
      await app.close();
      for (const spy of spies) spy.mockRestore();
    }
  });

  test("a later page of an answer asks nothing more", async () => {
    const feed = onDemandFeed("cost-pages");
    const up = upstream();
    await approveFeed(sql, feed);
    const app = Fastify();
    registerApiRoutes(app, sql, {
      registry,
      now: () => START,
      onDemand: {
        ...readThroughDeps(up.fetch, 5000),
        authority: await testAuthority(sql),
        catalog: { feeds: [feed] },
      },
    });
    try {
      const page = async (area: Area, cursor?: string) => {
        const res = await app.inject({
          url: `/features?kind=fuel_station&source=${feed.id}&limit=1&bbox=${area}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`,
        });
        expect(res.statusCode, res.body).toBe(200);
        return { headers: res.headers, ...(res.json() as { next?: string; records: object[] }) };
      };
      const first = await page([8, 49, 8.2, 49.1]);
      expect(up.calls).toHaveLength(2);
      expect(first.headers["cache-control"]).toBe("no-store");
      expect(first.next).toBeDefined();
      // Even over an area whose other cells were never asked for.
      const second = await page(FOUR, first.next);
      expect(second.records).toHaveLength(1);
      expect(up.calls).toHaveLength(2);
    } finally {
      await app.close();
    }
  });
});

describe("who waits for a cell", () => {
  test("what nobody waits for any more is not asked for, unless another search still does", async () => {
    const feed = onDemandFeed("wait-queue");
    const up = upstream();
    const { search, inFlight } = await searcher([feed], up.fetch);
    const release = up.hold();
    // Two of the four cells are under way; the others wait their turn when the first search gives up.
    const impatient = search(FOUR, { deadlineMs: 300 });
    await vi.waitFor(() => expect(up.calls).toHaveLength(2));
    const patient = search([8.1, 49.1, 8.2, 49.2], { deadlineMs: 10_000 });
    expect(await impatient).toMatchObject({ sources: [shortfall(feed.id, "deadline")] });
    release();
    expect(await patient).toMatchObject({ partial: false });
    await inFlight.done;
    expect(up.calls).toHaveLength(3);
    // The two under way were stored for whoever asks next; the fourth was never begun.
    expect(await traces(feed)).toEqual({ cells: 3, attempts: 3, reservations: 0 });
  });

  test("searches of one cell share its fetch only while it is read the same way", async () => {
    const feed = onDemandFeed("wait-edited");
    const edited = onDemandFeed("wait-edited", {
      endpoints: {
        main: {
          url: "https://example.test/wait-edited/v2?w={west}&s={south}&e={east}&n={north}",
          cadenceSec: 900,
        },
      },
    });
    const up = upstream();
    const old = await searcher([feed], up.fetch);
    const release = up.hold();
    const [first, second] = [old.search(ONE), old.search(ONE)];
    await vi.waitFor(() => expect(up.calls).toHaveLength(1));
    // The definition moves on while that fetch is out: neither is the other's.
    const next = await searcher([edited], up.fetch);
    const started = performance.now();
    const other = await next.search(ONE, { deadlineMs: 4000 });
    expect(other).toMatchObject({ sources: [shortfall(feed.id, "deadline")] });
    // It learns at once that the cell is busy, and does not sit the other fetch out.
    expect(performance.now() - started).toBeLessThan(2000);
    release();
    for (const read of [first, second]) {
      expect(await read).toMatchObject({ sources: [shortfall(feed.id, "unavailable")] });
    }
    expect(up.calls).toHaveLength(1);
    expect((await traces(feed)).cells).toBe(0);
    expect(await next.search(ONE)).toMatchObject({ partial: false });
    expect(up.calls.map((u) => u.pathname)).toEqual(["/wait-edited", "/wait-edited/v2"]);
  });

  test("an answer stored under an earlier definition or approval is not taken for the source's", async () => {
    const feed = onDemandFeed("wait-reapproved");
    const up = upstream();
    const { search } = await searcher([feed], up.fetch);
    await search(ONE);
    await search(ONE);
    expect(up.calls).toHaveLength(1);
    await sql`UPDATE conditions.source_approval SET epoch = epoch + 1 WHERE source_id = ${feed.id}`;
    await search(ONE);
    expect(up.calls).toHaveLength(2);
  });
});

describe("a process that may not ask", () => {
  test("says the source is unavailable, asks nothing and stores nothing", async () => {
    const feed = onDemandFeed("may-not");
    const up = upstream();
    const { search, authority } = await searcher([feed], up.fetch);
    const standby = { ...authority, assured: false };
    const unavailable = {
      partial: true,
      sources: [shortfall(feed.id, "unavailable", { action: "wait" })],
    };
    expect(await search(ONE, { authority: standby })).toEqual(unavailable);
    // Nor one that believes it holds the role, and does not.
    const former = { ...authority, owner: { ...authority.owner, incarnation: 99 } };
    expect(await search(ONE, { authority: { ...former, assured: true } })).toEqual(unavailable);
    await sql`UPDATE conditions.source_approval SET review = NULL WHERE source_id = ${feed.id}`;
    expect(await search(ONE)).toEqual(unavailable);
    expect(up.calls).toEqual([]);
    expect(await traces(feed)).toEqual(NOTHING);
  });
});
