import type { CatalogFeed } from "@openconditions/ingest-framework";
import { ensureObservationPartitions, retentionClasses } from "@openconditions/storage";
import { createTestDatabase, type TestDatabase } from "@openconditions/test-database";
import Fastify from "fastify";
import type postgres from "postgres";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import { registerApiRoutes } from "../api/routes.js";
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

const shortfall = (id: string, reason: string) => ({ id, complete: false, reason });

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
      sources: [shortfall(feed.id, "limited")],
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
    // Both are counted against the source's own limit as well.
    const [quota] = await sql<{ tokens: number }[]>`
      SELECT tokens::float8 AS tokens FROM conditions.on_demand_quota WHERE source_id = ${feed.id}`;
    expect(quota!.tokens).toBeCloseTo(58, 5);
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
    const standby = { owner: authority.owner, assured: false, signal: authority.signal };
    const unavailable = { partial: true, sources: [shortfall(feed.id, "unavailable")] };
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
