import { REVISIONED_CLASSES } from "@openconditions/core/server";
import {
  type CatalogFeed,
  type Cell,
  type CredentialValues,
  cellsCovering,
} from "@openconditions/ingest-framework";
import {
  ensureObservationPartitions,
  retentionClasses,
  sweepRecords,
  syncEventPublication,
  syncSources,
} from "@openconditions/storage";
import {
  createTestDatabase,
  guardPublications,
  type TestDatabase,
} from "@openconditions/test-database";
import Fastify, { type FastifyInstance } from "fastify";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import { registerApiRoutes } from "../api/routes.js";
import { registerScope } from "../api/scope.js";
import { StorageGuard } from "../capacity/guard.js";
import { SearchBudget } from "../on-demand/budget.js";
import { InFlight, shutdown } from "../shutdown.js";
import { approveFeed, lazyAuthority, testAuthority } from "./helpers/authority.js";
import { heldFor } from "./helpers/credentials.js";
import {
  fakeLookup,
  interactive,
  onDemandFeed,
  registry,
  START,
  stationOf,
  testDomain,
  upstream,
} from "./helpers/on-demand.js";

vi.mock("../domains.js", async (importOriginal) => {
  const { mockOnDemandDomain } = await import("./helpers/on-demand.js");
  return mockOnDemandDomain(importOriginal);
});
vi.mock("../importers/installed.js", async () => {
  const { mockOnDemandImporters } = await import("./helpers/on-demand.js");
  return mockOnDemandImporters();
});

type Rec = Record<string, unknown>;

let db: TestDatabase;
let sql: postgres.Sql;

beforeAll(async () => {
  db = await createTestDatabase();
  sql = db.sql;
  await ensureObservationPartitions(sql, { classes: retentionClasses(registry), now: START });
  // Every class has events, so what is missing from the outbox was kept out of it.
  await syncEventPublication(sql, REVISIONED_CLASSES);
}, 120_000);

afterAll(async () => {
  await db?.close();
}, 30_000);

/** The 0.1° cell whose south-west corner is given. */
const cellAt = (west: number, south: number): Cell =>
  cellsCovering([west, south, west + 0.1, south + 0.1], 0.1, [-180, -90, 180, 90])[0]!;

/** Two cells of 0.1°: 0.1/80/490 and 0.1/81/490. */
const TWO_CELLS = "8,49,8.2,49.1";

/** One test's source, its stub upstream, its clock and the record API reading through it. */
function harness(
  operator: string,
  opts: {
    storage?: StorageGuard;
    deadlineMs?: number;
    feed?: CatalogFeed;
    pool?: postgres.Sql;
    inFlight?: InFlight;
    fetch?: typeof fetch;
    credentials?: CredentialValues;
  } = {},
) {
  const feed = opts.feed ?? onDemandFeed(operator);
  const up = upstream();
  const clock = { now: new Date(START) };
  const app: FastifyInstance = Fastify();
  const token = "operator-token-of-the-demand-suite-012345";
  registerScope(app, token);
  const headers = { authorization: `Bearer ${token}` };
  const consent = `acquisition=interactive&acquireSource=${feed.id}`;
  const authority = lazyAuthority(sql);
  const approved = approveFeed(sql, feed);
  registerApiRoutes(app, opts.pool ?? sql, {
    registry,
    now: () => clock.now,
    onDemand: {
      authority,
      catalog: { feeds: [feed] },
      fetch: opts.fetch ?? up.fetch,
      ...(opts.storage ? { storage: opts.storage } : {}),
      ...(opts.credentials ? heldFor([feed], opts.credentials) : {}),
      lookup: fakeLookup,
      deadlineMs: opts.deadlineMs ?? 5000,
      instanceId: "test.local",
      ...(opts.inFlight ? { inFlight: opts.inFlight } : {}),
    },
  });
  const get = async (path: string) => {
    await Promise.all([authority.ready, approved]);
    const res = await app.inject({ method: "GET", headers, url: `${path}&${consent}` });
    expect(res.statusCode, res.body).toBe(200);
    return res.json() as Rec & { records: Rec[]; coverage?: Rec };
  };
  const features = (bbox?: string, extra = "") =>
    get(`/features?kind=fuel_station&source=${feed.id}${bbox ? `&bbox=${bbox}` : ""}${extra}`);
  const ledger = async () =>
    sql<{ cell: string; status: string; expires_at: Date | null; retry_at: Date | null }[]>`
      SELECT cell, status, expires_at, retry_at FROM conditions.on_demand_fetch
       WHERE source_id = ${feed.id} ORDER BY cell`;
  const outcomes = async () =>
    (
      await sql<{ outcome: string }[]>`
        SELECT outcome FROM conditions.source_poll_attempt WHERE source = ${feed.id} ORDER BY id`
    ).map((a) => a.outcome);
  const advance = (seconds: number) => {
    clock.now = new Date(clock.now.getTime() + seconds * 1000);
  };
  return { feed, up, clock, app, headers, consent, get, features, ledger, outcomes, advance };
}

const complete = (id: string) => ({ partial: false, sources: [{ id, complete: true }] });
/** What a reader can do about each shortfall; about an answer that is short itself, nothing. */
const HELPS: Record<string, object> = {
  too_many_cells: { action: "smaller_area" },
  limited: { action: "wait" },
  failed: { action: "wait" },
  deadline: { action: "retry" },
  missing_configuration: { action: "operator" },
};
const partial = (id: string, reason: string, more: object = {}) => ({
  partial: true,
  sources: [{ id, complete: false, reason, ...HELPS[reason], ...more }],
});
/** The part fails while an earlier answer for it is still stored. */
const STALE = { stale: true };

describe("on-demand read-through", () => {
  test("reserves storage before a cell claim and releases it after publication", async () => {
    let free = 1_000;
    const storage = new StorageGuard(async () => ({ database: { free, reserve: 100 } }));
    const h = harness("reserved", { storage });
    try {
      const box = "8,49,8.1,49.1";
      await h.features(box);
      expect(await h.outcomes()).toEqual([]);
      free = 10e9;
      expect((await h.features(box)).records.length).toBeGreaterThan(0);
      await storage.look();
      expect(storage.places()[0]?.free).toBe(free);
    } finally {
      await h.app.close();
    }
  });
  test.each(["transport", "parser"])(
    "redacts %s failures without changing last-good rows or backoff",
    async (stage) => {
      const secret = "fixture-cell-secret-51a9";
      const queryToken = "fixture-query-token-8c32";
      const feed = onDemandFeed(`redaction-${stage}`, {
        credentials: { token: { title: "Token" } },
        auth: { kind: "header-key", header: "X-Api-Key", credential: "token" },
      });
      const up = upstream();
      let failing = false;
      let transportCalls = 0;
      const error = () =>
        new Error(
          `cell failure ${secret} https://example.test/${secret}?token=${queryToken} repeated ${queryToken}`,
          { cause: new Error(secret) },
        );
      const transport: typeof fetch = async (input, init) => {
        transportCalls++;
        expect(new Headers(init?.headers).get("X-Api-Key")).toBe(secret);
        if (failing && stage === "transport") throw error();
        return up.fetch(input, init);
      };
      const h = harness(`redaction-${stage}`, {
        feed,
        fetch: transport,
        credentials: { [`${feed.id}.token`]: secret },
      });
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      let parse: ReturnType<typeof vi.spyOn> | undefined;
      try {
        await h.features("8,49,8.1,49.1");
        h.advance(901);
        failing = true;
        if (stage === "parser")
          parse = vi.spyOn(testDomain.formats[feed.format]!, "parse").mockImplementation(() => {
            throw error();
          });
        const read = await h.features("8,49,8.1,49.1");
        expect(read.coverage).toEqual(partial(feed.id, "failed", STALE));
        const [kept] = await sql<
          { n: number }[]
        >`SELECT count(*)::int AS n FROM conditions.feature WHERE source_id = ${feed.id} AND tombstoned_at IS NULL`;
        expect(kept?.n).toBe(1);
        expect((await h.ledger())[0]?.status).toBe("failed");
        const [status] = await sql<
          { last_error: string; last_outcome: string }[]
        >`SELECT last_error,last_outcome FROM conditions.source_status WHERE source = ${feed.id}`;
        expect(status?.last_outcome).toBe("failed");
        const attempts = await sql<
          { outcome: string; error: string | null }[]
        >`SELECT outcome,error FROM conditions.source_poll_attempt WHERE source = ${feed.id} ORDER BY id`;
        expect(attempts.map((a) => a.outcome)).toEqual(["changed", "failed"]);
        for (const diagnostic of [
          warn.mock.calls.flat().join(" "),
          status!.last_error,
          attempts.at(-1)!.error!,
        ]) {
          expect(diagnostic).toContain("cell failure");
          expect(diagnostic).not.toContain(secret);
          expect(diagnostic).not.toContain(queryToken);
        }
        const calls = transportCalls;
        h.advance(1);
        expect((await h.features("8,49,8.1,49.1")).coverage).toEqual(
          partial(feed.id, "failed", { ...STALE, retryAfterSec: 119 }),
        );
        expect(transportCalls).toBe(calls);
      } finally {
        parse?.mockRestore();
        warn.mockRestore();
        await h.app.close();
      }
    },
    60_000,
  );
  test("a bbox read fetches the stale cells once and answers from storage", async () => {
    const h = harness("once");
    const read = await h.features(TWO_CELLS);
    expect(h.up.calls).toHaveLength(2);
    expect(read.coverage).toEqual(complete(h.feed.id));
    expect(read.records.map((r) => r["id"]).sort()).toEqual(
      [
        `oc:feature:${h.feed.id}:${stationOf(8, 49)}`,
        `oc:feature:${h.feed.id}:${stationOf(8.1, 49)}`,
      ].sort(),
    );
    const expiresAt = new Date(START.getTime() + 900_000).toISOString();
    for (const record of read.records) {
      expect(record["provenance"]).toMatchObject({
        accessMode: "on_demand",
        attribution: { provider: "Test cell stations", license: "CC0-1.0" },
      });
      expect((record["freshness"] as Rec)["expiresAt"]).toBe(expiresAt);
    }
    expect((await h.ledger()).map((r) => [r.cell, r.status, r.expires_at?.toISOString()])).toEqual([
      ["0.1/80/490", "fresh", expiresAt],
      ["0.1/81/490", "fresh", expiresAt],
    ]);
    const [status] = await sql<{ last_outcome: string }[]>`
      SELECT last_outcome FROM conditions.source_status WHERE source = ${h.feed.id}`;
    expect(status?.last_outcome).toBe("changed");

    // The readings and offers of the same area are already in storage.
    const latest = await h.get(
      `/observations/latest?property=fuel.price&source=${h.feed.id}&bbox=${TWO_CELLS}`,
    );
    expect(latest.records).toHaveLength(2);
    expect(latest.coverage).toEqual(complete(h.feed.id));
    const offers = await h.get(`/offers?kind=energy_tariff&source=${h.feed.id}&bbox=${TWO_CELLS}`);
    expect(offers.records).toHaveLength(2);
    expect(offers.coverage).toEqual(complete(h.feed.id));
    expect(h.up.calls).toHaveLength(2);
  }, 60_000);

  test("a fresh cell is not refetched until it expires", async () => {
    const h = harness("fresh");
    await h.features(TWO_CELLS);
    expect(h.up.calls).toHaveLength(2);
    h.advance(899);
    const cached = await h.features(TWO_CELLS);
    expect(h.up.calls).toHaveLength(2);
    expect(cached.coverage).toEqual(complete(h.feed.id));
    expect(cached.records).toHaveLength(2);
    h.advance(2);
    const refreshed = await h.features(TWO_CELLS);
    expect(h.up.calls).toHaveLength(4);
    expect(refreshed.coverage).toEqual(complete(h.feed.id));
    expect(refreshed.records).toHaveLength(2);
  }, 60_000);

  test("concurrent reads of one stale cell share one upstream fetch", async () => {
    const h = harness("flight");
    const release = h.up.hold();
    const reads = Promise.all([h.features("8,49,8.1,49.1"), h.features("8.02,49.02,8.08,49.08")]);
    await vi.waitFor(() => expect(h.up.calls).toHaveLength(1));
    // Another process reading the same cell finds its attempt running and does
    // not fetch it; once that one wrote it, it finds the answer.
    vi.resetModules();
    const other = await import("../on-demand/fetch-cell.js");
    const authority = await testAuthority(sql);
    const otherSql = postgres(db.url, { max: 2 });
    try {
      const elsewhere = () => {
        const deps = {
          authority,
          fetch: h.up.fetch,
          now: () => h.clock.now,
          registry,
          instanceId: "test.local",
          lookup: fakeLookup,
        };
        return other.wantCell(
          otherSql,
          h.feed,
          cellAt(8, 49),
          deps,
          new SearchBudget(),
          interactive(h.feed),
        ).outcome;
      };
      expect(await elsewhere()).toBe("busy");
      release();
      const [first, second] = await reads;
      expect(await elsewhere()).toBe("complete");
      expect(h.up.calls).toHaveLength(1);
      for (const read of [first, second]) {
        expect(read.coverage).toEqual(complete(h.feed.id));
        expect(read.records).toHaveLength(1);
      }
    } finally {
      await otherSql.end();
    }
  }, 60_000);

  test("a cell another process is fetching is left to it, until that process is gone", async () => {
    const h = harness("claimed");
    await approveFeed(sql, h.feed);
    const { owner } = await testAuthority(sql);
    await sql`
      INSERT INTO conditions.source_poll_attempt
        (source, attempted_at, outcome, network_validated, purpose, scope, role, incarnation,
         approval_epoch, generation)
      VALUES (${h.feed.id}, ${START}, 'running', false, 'cell', 'cell:0.1/80/490', 'primary',
              ${owner.incarnation}, 0, 1)`;
    const running = await h.features("8,49,8.1,49.1");
    expect(h.up.calls).toHaveLength(0);
    expect(running.coverage).toEqual(partial(h.feed.id, "deadline"));
    expect(await h.ledger()).toEqual([]);

    // Its process lost the role to this one.
    await sql`UPDATE conditions.source_poll_attempt SET incarnation = 0 WHERE source = ${h.feed.id}`;
    const lapsed = await h.features("8,49,8.1,49.1");
    expect(h.up.calls).toHaveLength(1);
    expect(lapsed.coverage).toEqual(complete(h.feed.id));
    expect(lapsed.records).toHaveLength(1);
    expect(await h.outcomes()).toEqual(["superseded", "changed"]);
  }, 60_000);

  test.each(["answered", "failed"])(
    "a fetch whose approval ended before its publisher %s changes nothing but its quota",
    async (how) => {
      const inFlight = new InFlight();
      const feed = onDemandFeed(`lost-${how}`, { requestLimits: { perDay: 5 } });
      const h = harness(`lost-${how}`, { feed, deadlineMs: 100, inFlight });
      h.up.fail(how === "failed");
      const release = h.up.hold();
      const read = await h.features("8,49,8.1,49.1");
      expect(read.coverage).toEqual(partial(h.feed.id, "deadline"));

      await sql`
      UPDATE conditions.source_approval SET epoch = epoch + 1, review = NULL
       WHERE source_id = ${h.feed.id}`;
      release();
      await inFlight.done;

      // This API process still has the old approved catalogue. Even a new explicit operator
      // request after the denial committed cannot dispatch or spend another request.
      const retry = await h.features("8,49,8.1,49.1");
      expect(retry.coverage).toMatchObject({
        partial: true,
        sources: [{ id: feed.id, reason: "unavailable" }],
      });
      await inFlight.done;
      expect(h.up.calls).toHaveLength(1);
      expect(await h.ledger()).toEqual([]);
      const [countRow] = await sql<{ n: number }[]>`
      SELECT count(*)::int AS n FROM conditions.feature WHERE source_id = ${h.feed.id}`;
      expect(countRow?.n).toBe(0);
      expect(await h.outcomes()).toEqual(["superseded"]);
      expect(
        await sql`SELECT 1 FROM conditions.source_status WHERE source = ${h.feed.id}`,
      ).toHaveLength(0);
      expect([
        ...(await sql`
          SELECT (SELECT sum(value::int)::int FROM jsonb_each_text(days)) AS spent
            FROM conditions.on_demand_quota WHERE source_id = ${h.feed.id}`),
      ]).toEqual([{ spent: 1 }]);
    },
    60_000,
  );

  test("a slow upstream holds no database connection", async () => {
    // A pool of one connection: a fetch holding it would starve every query.
    const pool = postgres(db.url, { max: 1 });
    try {
      const h = harness("connection", { pool, deadlineMs: 100 });
      const release = h.up.hold();
      const read = await h.features("8,49,8.1,49.1");
      expect(read.coverage).toEqual(partial(h.feed.id, "deadline"));
      expect(h.up.calls).toHaveLength(1);
      const [probe] = await Promise.race([
        pool<{ ok: number }[]>`SELECT 1 AS ok`,
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error("the pool is held")), 2000).unref(),
        ),
      ]);
      expect(probe!.ok).toBe(1);
      release();
      await vi.waitFor(async () =>
        expect((await h.ledger()).map((r) => r.status)).toEqual(["fresh"]),
      );
    } finally {
      await pool.end();
    }
  }, 60_000);

  test("a wide read fetches all its cells within the deadline when the upstream is quick", async () => {
    const h = harness("quick", { deadlineMs: 2000 });
    // Four cells, the source's cap.
    const read = await h.features("8,49,8.2,49.2");
    expect(h.up.calls).toHaveLength(4);
    expect(read.coverage).toEqual(complete(h.feed.id));
    expect(read.records).toHaveLength(4);
  }, 60_000);

  test("a cell with no stations is recorded as an empty answer", async () => {
    const h = harness("empty");
    h.up.answerEmpty(true);
    const nothing = { partial: false, sources: [{ id: h.feed.id, complete: true, empty: true }] };
    // Told apart from an area nobody was asked about, from the cache as well.
    for (let read = 0; read < 2; read++) {
      const body = await h.features("8,49,8.1,49.1");
      expect(body.coverage).toEqual(nothing);
      expect(body.records).toEqual([]);
    }
    expect(h.up.calls).toHaveLength(1);
    const [status] = await sql<{ last_outcome: string }[]>`
      SELECT last_outcome FROM conditions.source_status WHERE source = ${h.feed.id}`;
    expect(status?.last_outcome).toBe("complete_empty");
  }, 60_000);

  test("a cell whose answer reached the result cap is kept, and every read says it was cut", async () => {
    const h = harness("capped");
    h.up.answerCapped(true);
    for (let read = 0; read < 2; read++) {
      const body = await h.features("8,49,8.1,49.1");
      expect(body.records).toHaveLength(1);
      expect(body.coverage).toEqual(partial(h.feed.id, "capped"));
    }
    expect(h.up.calls).toHaveLength(1);
    expect((await h.ledger()).map((r) => r.status)).toEqual(["fresh"]);
    const [status] = await sql<{ last_outcome: string; last_error: string | null }[]>`
      SELECT last_outcome, last_error FROM conditions.source_status WHERE source = ${h.feed.id}`;
    expect(status?.last_outcome).toBe("partial");
    expect(status?.last_error).toMatch(/^an answer reached the result cap/);
  }, 60_000);

  test("a cell that is fresh for hours keeps what it holds, however it was answered", async () => {
    const base = onDemandFeed("long-lived");
    const feed = { ...base, onDemand: { ...base.onDemand!, ttlSec: 6 * 3600 } };
    await syncSources(sql, [feed]);
    const h = harness("long-lived", { feed });
    const sweep = () =>
      sweepRecords(sql, {
        registry,
        instanceId: "test.local",
        now: h.clock.now.toISOString(),
        historyDays: 30,
      });
    /** Whose prices of the cell a reader is given, the combined one among them. */
    const prices = async () => {
      const url = "/observations/latest?property=fuel.price&bbox=8,49,8.1,49.1";
      const given = [await h.get(url), await h.get(`${url}&canonical=1`)];
      return given.map(({ records }) =>
        records.flatMap((r) => {
          const { sourceId, mergedSources = [] } = r["provenance"] as {
            sourceId: string;
            mergedSources?: { source: string }[];
          };
          const from = [sourceId, ...mergedSources.map(({ source }) => source)];
          return from.includes(h.feed.id) ? [sourceId] : [];
        }),
      );
    };
    // The database dates what it accepts by its own clock.
    h.clock.now = new Date();
    h.up.answerCapped(true);
    expect((await h.features("8,49,8.1,49.1")).records).toHaveLength(1);
    const stated = [[h.feed.id], ["@fused"]];
    expect(await prices()).toEqual(stated);

    // Long after a source that is polled would have lapsed, no reader asks for the cell again.
    h.advance(5 * 3600);
    expect(await sweep()).toMatchObject({ orphaned: 0 });
    expect((await h.features("8,49,8.1,49.1")).records).toHaveLength(1);
    expect(await prices()).toEqual(stated);
    expect(h.up.calls).toHaveLength(1);

    h.advance(3600 + 1);
    expect(await sweep()).toMatchObject({ orphaned: 0 });
    expect((await h.features("8,49,8.1,49.1")).records).toHaveLength(1);
    expect(h.up.calls).toHaveLength(2);
  }, 60_000);

  test("a read wider than maxCellsPerRead fetches nothing and is partial", async () => {
    const h = harness("wide");
    // Six cells, the source's cap is four.
    const read = await h.features("8,49,8.3,49.2");
    expect(h.up.calls).toHaveLength(0);
    expect(read.coverage).toEqual(partial(h.feed.id, "too_many_cells"));
    expect(read.records).toEqual([]);
    expect(await h.ledger()).toEqual([]);
  }, 60_000);

  test("a failed cell keeps the old rows and is not refetched within its backoff", async () => {
    const h = harness("failed");
    await h.features(TWO_CELLS);
    expect(h.up.calls).toHaveLength(2);
    h.advance(901);
    h.up.fail(true);
    const failed = await h.features(TWO_CELLS);
    expect(h.up.calls).toHaveLength(4);
    expect(failed.coverage).toEqual(partial(h.feed.id, "failed", STALE));
    const retryAt = new Date(h.clock.now.getTime() + 120_000).toISOString();
    expect((await h.ledger()).map((r) => [r.status, r.retry_at?.toISOString()])).toEqual([
      ["failed", retryAt],
      ["failed", retryAt],
    ]);
    const [kept] = await sql<{ n: number }[]>`
      SELECT count(*)::int AS n FROM conditions.feature
       WHERE source_id = ${h.feed.id} AND tombstoned_at IS NULL`;
    expect(kept!.n).toBe(2);
    const [status] = await sql<{ last_outcome: string; last_error: string | null }[]>`
      SELECT last_outcome, last_error FROM conditions.source_status WHERE source = ${h.feed.id}`;
    expect(status?.last_outcome).toBe("failed");
    expect(status?.last_error).toMatch(/503/);

    h.up.fail(false);
    h.advance(119);
    const backingOff = await h.features(TWO_CELLS);
    expect(h.up.calls).toHaveLength(4);
    expect(backingOff.coverage).toEqual(
      partial(h.feed.id, "failed", { ...STALE, retryAfterSec: 1 }),
    );
    h.advance(2);
    const retried = await h.features(TWO_CELLS);
    expect(h.up.calls).toHaveLength(6);
    expect(retried.coverage).toEqual(complete(h.feed.id));
    expect(retried.records).toHaveLength(2);
  }, 60_000);

  test("an upstream slower than the deadline: the read answers without it, the write lands later", async () => {
    const h = harness("deadline", { deadlineMs: 200 });
    const release = h.up.hold();
    const started = Date.now();
    const read = await h.features("8,49,8.1,49.1");
    expect(Date.now() - started).toBeLessThan(3000);
    expect(read.coverage).toEqual(partial(h.feed.id, "deadline"));
    expect(read.records).toEqual([]);
    // Asked for, not yet answered.
    expect(await h.ledger()).toEqual([]);
    expect(await h.outcomes()).toEqual(["running"]);

    release();
    await vi.waitFor(async () =>
      expect((await h.ledger()).map((r) => r.status)).toEqual(["fresh"]),
    );
    const later = await h.features("8,49,8.1,49.1");
    expect(h.up.calls).toHaveLength(1);
    expect(later.coverage).toEqual(complete(h.feed.id));
    expect(later.records).toHaveLength(1);
  }, 60_000);

  test("shutdown waits for a cell fetch the read left running past its deadline", async () => {
    const inFlight = new InFlight();
    const h = harness("shutdown", { deadlineMs: 100, inFlight });
    const release = h.up.hold();
    const read = await h.features("8,49,8.1,49.1");
    expect(read.coverage).toEqual(partial(h.feed.id, "deadline"));

    let ledgerAtEnd: string[] | undefined;
    const closing = shutdown({
      stop: [],
      background: [inFlight],
      app: h.app,
      // The database stays open for the other tests; what matters is what
      // the fetch wrote by the time shutdown would close it.
      databases: [
        {
          end: async () => {
            ledgerAtEnd = (await h.ledger()).map((r) => r.status);
          },
        },
      ],
    });
    setTimeout(release, 50);
    await closing;
    expect(ledgerAtEnd).toEqual(["fresh"]);
  }, 60_000);

  test("a read without bbox, or outside every coverage, never fetches", async () => {
    const h = harness("never");
    const unbounded = await h.features();
    expect(unbounded.coverage).toBeUndefined();
    const outside = await h.features("10,49,10.1,49.1");
    expect(outside.coverage).toBeUndefined();
    // A kind, property or domain the source does not produce.
    const ferry = await h.get(`/features?kind=ferry_terminal&bbox=${TWO_CELLS}`);
    expect(ferry.coverage).toBeUndefined();
    const speed = await h.get(`/observations/latest?property=traffic.speed&bbox=${TWO_CELLS}`);
    expect(speed.coverage).toBeUndefined();
    const roads = await h.get(`/features?domain=roads&bbox=${TWO_CELLS}`);
    expect(roads.coverage).toBeUndefined();
    // A read naming other sources, or for a past instant.
    const other = await h.get(`/features?kind=fuel_station&source=de-other-fuel&bbox=${TWO_CELLS}`);
    expect(other.coverage).toBeUndefined();
    const past = new Date(START.getTime() - 3_600_000).toISOString();
    const history = await h.features(TWO_CELLS, `&at=${past}`);
    expect(history.coverage).toBeUndefined();
    const latestThen = await h.get(
      `/observations/latest?property=fuel.price&bbox=${TWO_CELLS}&at=${past}`,
    );
    expect(latestThen.coverage).toBeUndefined();
    // Neither do the GeoJSON and JSON-LD variants.
    for (const variant of ["geojson", "jsonld"]) {
      const res = await h.app.inject({
        method: "GET",
        url: `/features.${variant}?kind=fuel_station&bbox=${TWO_CELLS}`,
      });
      expect(res.statusCode).toBe(200);
    }
    expect(h.up.calls).toHaveLength(0);

    // The domain alone reads through.
    const fuel = await h.get(`/features?domain=fuel&source=${h.feed.id}&bbox=${TWO_CELLS}`);
    expect(fuel.coverage).toEqual(complete(h.feed.id));
    expect(h.up.calls).toHaveLength(2);
  }, 60_000);

  test("an expired on-demand feature read by id refetches its own cell and answers fresh, or 404 when gone", async () => {
    const h = harness("byid");
    // Keep this cluster separate from still-live members written by other tests.
    await h.features("8.6,49.5,8.8,49.6");
    expect(h.up.calls).toHaveLength(2);
    const id = `oc:feature:${h.feed.id}:${stationOf(8.6, 49.5)}`;
    const byId = (featureId: string, query = h.consent, headers = h.headers) =>
      h.app.inject({
        method: "GET",
        headers,
        url: `/features/${encodeURIComponent(featureId)}?${query}`,
      });
    const checkStored = async (featureId: string, calls: number) => {
      expect((await byId(featureId, h.consent, { authorization: "" })).statusCode).toBe(404);
      for (const query of [
        "",
        "acquisition=stored",
        `acquisition=interactive&acquireSource=other`,
        `${h.consent}&at=${h.clock.now.toISOString()}`,
      ]) {
        expect((await byId(featureId, query)).statusCode).toBe(404);
      }
      expect(h.up.calls).toHaveLength(calls);
    };

    // Expired, not yet swept: the read refetches the one cell holding it.
    h.advance(901);
    await checkStored(id, 2);
    const fresh = await byId(id);
    expect(fresh.statusCode, fresh.body).toBe(200);
    expect(h.up.calls).toHaveLength(3);
    expect(h.up.calls[2]!.searchParams.get("w")).toBe("8.6");
    expect(h.up.calls[2]!.searchParams.get("s")).toBe("49.5");
    const record = (fresh.json() as Rec)["record"] as Rec;
    expect((record["freshness"] as Rec)["expiresAt"]).toBe(
      new Date(h.clock.now.getTime() + 900_000).toISOString(),
    );

    // So does a read of its canonical feature.
    const canonicalId = ((fresh.json() as Rec)["canonical"] as Rec)["canonicalFeatureId"] as string;
    h.advance(901);
    await checkStored(canonicalId, 3);
    const cluster = await byId(canonicalId);
    expect(cluster.statusCode, cluster.body).toBe(200);
    expect(h.up.calls).toHaveLength(4);

    // The upstream no longer lists the station: it is gone.
    h.advance(901);
    h.up.answerEmpty(true);
    const gone = await byId(id);
    expect(gone.statusCode).toBe(404);
    expect(gone.json().coverage.sources).toEqual([{ id: h.feed.id, complete: true, empty: true }]);
    expect(h.up.calls).toHaveLength(5);
  }, 60_000);

  test("a fetched cell is published here, stamped, and told to nobody", async () => {
    const guard = await guardPublications(sql);
    const h = harness("guarded");
    const tables = (changes: Awaited<ReturnType<typeof guard.watch>>) =>
      [...new Set(changes.map((c) => c.table))].sort();
    const all = ["feature", "observation_latest", "offer"];
    const fetched = await guard.watch(() => h.features(TWO_CELLS));
    expect(fetched.filter((c) => c.problem !== null)).toEqual([]);
    expect(tables(fetched)).toEqual(all);
    expect(
      await sql`SELECT 1 FROM conditions.federation_outbox WHERE source_id = ${h.feed.id}`,
    ).toEqual([]);
    const other = harness("unguarded");
    const caught = await guard.without("stamps", () => other.features(TWO_CELLS));
    expect(tables(caught.filter((c) => c.problem !== null))).toEqual(all);
  }, 60_000);

  test("on-demand records expire and are swept, and never enter the outbox", async () => {
    const h = harness("swept");
    await h.features(TWO_CELLS);
    await h.get(`/observations/latest?property=fuel.price&source=${h.feed.id}&bbox=${TWO_CELLS}`);
    const count = async (table: string) => {
      const [row] = await sql.unsafe<{ n: number }[]>(
        `SELECT count(*)::int AS n FROM conditions.${table} WHERE source_id = $1`,
        [h.feed.id],
      );
      return row!.n;
    };
    expect(await count("feature")).toBe(2);
    expect(await count("offer")).toBe(2);
    expect(await count("observation_latest")).toBe(2);
    const [journal] = await sql<{ n: number }[]>`
      SELECT count(*)::int AS n FROM conditions.federation_outbox
       WHERE record_id LIKE ${`%${h.feed.id}%`} OR snapshot::text LIKE ${`%${h.feed.id}%`}`;
    expect(journal!.n).toBe(0);

    const sweep = (at: Date) =>
      sweepRecords(sql, {
        registry,
        instanceId: "test.local",
        now: at.toISOString(),
        historyDays: 30,
      });
    await sweep(new Date(START.getTime() + 899_000));
    expect(await count("feature")).toBe(2);
    const swept = await sweep(new Date(START.getTime() + 901_000));
    expect(swept.dropped).toBeGreaterThanOrEqual(6);
    expect(await count("feature")).toBe(0);
    expect(await count("offer")).toBe(0);
    expect(await count("observation_latest")).toBe(0);
  }, 60_000);
});
