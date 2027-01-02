import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { REVISIONED_CLASSES, sealInstanceId } from "@openconditions/core/server";
import { switchAuthority } from "@openconditions/federation";
import { type CatalogFeed, createFetchState, guardedFetch } from "@openconditions/ingest-framework";
import {
  ensureObservationPartitions,
  retentionClasses,
  syncEventPublication,
  syncSources,
} from "@openconditions/storage";
import { createTestDatabase, type TestDatabase } from "@openconditions/test-database";
import postgres from "postgres";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { denySources } from "../acquisition/deny.js";
import { runJob } from "../authority/auxiliary.js";
import { settleDispatch, workGate } from "../authority/dispatch.js";
import { claimRole, releaseRole, type WorkAuthority } from "../authority/lease.js";
import {
  admitWorkIn,
  assertPermit,
  carriedUnder,
  closeAbandonedAttempts,
  closeSuperseded,
  guardEffects,
  rememberSettled,
  type WorkPermit,
  WorkSuperseded,
} from "../authority/permit.js";
import { admit } from "../authority/work.js";
import * as publish from "../pipeline/publish.js";
import { createRoleState, type RunDeps, runSource } from "../pipeline/run.js";
import { recordUnpolled } from "../pipeline/source-status.js";
import { admitWork, approveFeed, pollOf, testAuthority } from "./helpers/authority.js";
import {
  fakeLookup,
  LIST_FORMAT,
  onDemandFeed,
  registry,
  START,
  testDomain,
} from "./helpers/on-demand.js";

vi.mock("../domains.js", async (importOriginal) => {
  const { mockOnDemandDomain } = await import("./helpers/on-demand.js");
  return mockOnDemandDomain(importOriginal);
});
vi.mock("../importers/installed.js", async () => {
  const { mockOnDemandImporters } = await import("./helpers/on-demand.js");
  return mockOnDemandImporters();
});

const INSTANCE = "races.example.org";

let db: TestDatabase;
/** The process under test, and whatever acts beside it: another process or an operator's command. */
let sql: postgres.Sql;
let other: postgres.Sql;

beforeAll(async () => {
  db = await createTestDatabase({ pool: { max: 4 } });
  sql = db.sql;
  other = postgres(db.url, { max: 2, onnotice: () => {} });
  await ensureObservationPartitions(sql, { classes: retentionClasses(registry), now: START });
  await sealInstanceId(sql, INSTANCE);
  // Every class has events, so that a poll without effect shows in the journal too.
  await syncEventPublication(sql, REVISIONED_CLASSES);
  await sql`CREATE TABLE conditions.job_probe (job text)`;
}, 120_000);
beforeEach(async () => {
  await sql`TRUNCATE conditions.ingest_role_lease, conditions.source_approval,
    conditions.source_poll_attempt, conditions.source_status, conditions.source_endpoint, conditions.dispatch_reservation,
    conditions.federation_outbox`;
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});
afterAll(async () => {
  await other?.end();
  await db?.close();
}, 30_000);

/** A polled source of one fuel station list, as each test names it. */
function polledFeed(operator: string, over: { cadenceSec?: number; url?: string } = {}) {
  const { onDemand: _, ...feed } = onDemandFeed(operator);
  const cadenceSec = over.cadenceSec ?? 900;
  const url = over.url ?? `https://example.test/${operator}`;
  return Object.assign(onDemandFeed(operator), {
    ...feed,
    format: LIST_FORMAT,
    onDemand: undefined,
    accessMode: "bulk",
    cadenceSec,
    endpoints: { main: { url, cadenceSec } },
  }) as CatalogFeed;
}

const station = (id: string, e5 = "1.799") => ({ id, lon: 8.4, lat: 49.4, e5 });
const answer = (...stations: object[]) =>
  new Response(JSON.stringify(stations), {
    headers: { "content-type": "application/json", etag: '"v1"' },
  });

/** One process that polls `feed`, whose publisher answers with what `respond` says. */
async function poller(
  feed: CatalogFeed,
  respond: (init: RequestInit | undefined) => Promise<Response> | Response,
  authority?: WorkAuthority,
) {
  const roles = createRoleState();
  const fetchState = createFetchState();
  const requests: string[] = [];
  const held = authority ?? (await testAuthority(sql));
  const poll = (at: string, over: Partial<RunDeps> = {}) =>
    runSource(feed, {
      sql,
      authority: held,
      roles,
      fetchState,
      fetch: (async (url: string | URL | Request, init?: RequestInit) => {
        requests.push(String(url));
        return respond(init);
      }) as typeof fetch,
      lookup: fakeLookup,
      now: () => at,
      model: { registry, instanceId: INSTANCE },
      ...over,
    });
  return { poll, roles, fetchState, requests };
}

const at = (minutes: number) => new Date(START.getTime() + minutes * 60_000).toISOString();

const stored = async (feed: CatalogFeed) =>
  (
    await sql<{ id: string }[]>`
      SELECT id FROM conditions.feature WHERE source_id = ${feed.id} AND tombstoned_at IS NULL
       ORDER BY id`
  ).map((r) => r.id.slice(r.id.lastIndexOf(":") + 1));
const statusOf = async (feed: Pick<CatalogFeed, "id">) =>
  (
    await sql`
      SELECT s.*, (SELECT max(accepted_attempt) FROM conditions.source_endpoint
                    WHERE source_id = s.source) AS accepted_attempt
        FROM conditions.source_status s WHERE source = ${feed.id}`
  )[0];
const outcomes = async (source: string) =>
  (
    await sql<{ outcome: string }[]>`
      SELECT outcome FROM conditions.source_poll_attempt WHERE source = ${source} ORDER BY id`
  ).map((r) => r.outcome);
const journalled = async (feed: CatalogFeed) =>
  (
    await sql<{ operation: string }[]>`
      SELECT operation FROM conditions.federation_outbox
       WHERE record_id LIKE ${`%${feed.id}%`} ORDER BY seq`
  ).map((r) => r.operation);

const deny = (feed: CatalogFeed) =>
  denySources(other, INSTANCE, {
    ids: [feed.id],
    uses: ["redistribute"],
    actor: "cli:test",
    reason: "a race",
  });

/** The primary's lease lapses, by the database's clock. */
const lapse = () => other`
  UPDATE conditions.ingest_role_lease SET expires_at = clock_timestamp() - interval '6 seconds'
   WHERE role = 'primary'`;

/** Another process takes the primary role over once it lapsed. */
async function succeed(): Promise<WorkAuthority> {
  await lapse();
  const owner = await claimRole(other, {
    role: "primary",
    holder: "successor",
    compatibility: "c",
  });
  if (!owner) throw new Error("the role was not free");
  return { owner, assured: true, signal: new AbortController().signal, store: other };
}

/** Lets every request that may still be under way count as over. */
const settleAll = () =>
  other`UPDATE conditions.dispatch_reservation SET clear_at = clock_timestamp()`;

/** A response the test gives when it wants to, once the request is out. */
function heldBack() {
  let give!: (response: Response) => void;
  let sent!: () => void;
  const out = new Promise<void>((resolve) => {
    sent = resolve;
  });
  const response = new Promise<Response>((resolve) => {
    give = resolve;
  });
  return {
    out,
    give,
    respond: () => {
      sent();
      return response;
    },
  };
}

/** What a poll may leave behind when it changed nothing. */
async function expectNothingOf(feed: CatalogFeed, p: Awaited<ReturnType<typeof poller>>) {
  expect(await stored(feed)).toEqual([]);
  expect(await statusOf(feed)).toBeUndefined();
  expect(await journalled(feed)).toEqual([]);
  expect(p.roles.lastFetchedAt).toEqual({});
  expect(p.roles.payloads).toEqual({});
}

describe("a poll whose authority ends while it runs", () => {
  it("publishes, for comparison, while nothing changes", async () => {
    const feed = polledFeed("race-plain");
    await syncSources(sql, [feed]);
    await approveFeed(sql, feed);
    const p = await poller(feed, () => answer(station("a")));
    expect(await p.poll(at(0))).toMatchObject({ outcome: "changed" });
    expect(await stored(feed)).toEqual(["a"]);
    expect(await outcomes(feed.id)).toEqual(["changed"]);
    expect(p.roles.lastFetchedAt).toHaveProperty("main");
    expect(await journalled(feed)).toContain("create");
    // Its request ended, and was noted as ended.
    expect(await sql`SELECT 1 FROM conditions.dispatch_reservation`).toHaveLength(0);
  });

  it("writes nothing after a denial, in the database or in memory", async () => {
    const feed = polledFeed("race-denied");
    await syncSources(sql, [feed]);
    await approveFeed(sql, feed);
    const p = await poller(feed, async () => {
      await deny(feed);
      return answer(station("a"));
    });
    expect(await p.poll(at(0))).toMatchObject({ superseded: true, count: 0 });
    await expectNothingOf(feed, p);
    expect(await outcomes(feed.id)).toEqual(["superseded"]);
    // Nor is a request made for it any more.
    expect(await p.poll(at(20))).toMatchObject({ refused: { reason: "not_approved" } });
    expect(p.requests).toHaveLength(1);
  });

  it("counts nothing towards a shrink it may not publish any more", async () => {
    vi.stubEnv("OPENCONDITIONS_SHRINK_TRIPWIRE_RATIO", "0.9");
    const feed = polledFeed("race-shrink");
    await syncSources(sql, [feed]);
    await approveFeed(sql, feed);
    const shrunk = () =>
      sql`SELECT answers FROM conditions.source_shrink WHERE source_id = ${feed.id}`;
    let denied = false;
    let stations = ["a", "b", "c"];
    const p = await poller(feed, async () => {
      if (denied) await deny(feed);
      return answer(...stations.map((id) => station(id)));
    });
    expect(await p.poll(at(0))).toMatchObject({ outcome: "changed" });
    stations = ["a"];
    expect((await p.poll(at(20))).error).toMatch(/shrank/);
    expect(await shrunk()).toEqual([{ answers: 1 }]);
    denied = true;
    expect(await p.poll(at(40))).toMatchObject({ superseded: true });
    expect(await shrunk()).toEqual([{ answers: 1 }]);
  });

  it("leaves the memory of a format that accepts a poll whole as it was", async () => {
    const feed = polledFeed("race-whole");
    await syncSources(sql, [feed]);
    await approveFeed(sql, feed);
    const slot = testDomain.slots[LIST_FORMAT] as { atomicCandidate?: true };
    slot.atomicCandidate = true;
    try {
      let denied = false;
      const p = await poller(feed, async () => {
        if (denied) await deny(feed);
        return answer(station(denied ? "b" : "a"));
      });
      expect(await p.poll(at(0))).toMatchObject({ outcome: "changed" });
      const before = structuredClone(p.roles);
      denied = true;
      expect(await p.poll(at(20))).toMatchObject({ superseded: true });
      expect(p.roles).toEqual(before);
    } finally {
      delete slot.atomicCandidate;
    }
  });

  it("rolls back what it wrote when the denial comes during the write, and holds the denial up by nothing", async () => {
    const feed = polledFeed("race-writing");
    await syncSources(sql, [feed]);
    await approveFeed(sql, feed);
    const block = await other.reserve();
    await sql.unsafe(`
      CREATE FUNCTION conditions.pause_write() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN PERFORM pg_advisory_xact_lock(424242); RETURN NULL; END $$;
      CREATE TRIGGER pause_write AFTER INSERT ON conditions.feature
        FOR EACH STATEMENT EXECUTE FUNCTION conditions.pause_write()`);
    try {
      await block`SELECT pg_advisory_lock(424242)`;
      const p = await poller(feed, () => answer(station("a"), station("b")));
      const running = p.poll(at(0));
      await expect
        .poll(
          async () =>
            (await sql`SELECT 1 FROM pg_locks WHERE NOT granted AND objid = 424242`).length,
          { timeout: 10_000 },
        )
        .toBe(1);
      // The poll holds the source's writer lock and has its rows written: the denial waits for neither.
      const [lock] = await sql<{ free: boolean }[]>`
        SELECT pg_try_advisory_xact_lock(hashtext(${feed.id})) AS free`;
      expect(lock?.free).toBe(false);
      const started = performance.now();
      expect((await deny(feed)).denied).toEqual([feed.id]);
      expect(performance.now() - started).toBeLessThan(5_000);
      await block`SELECT pg_advisory_unlock(424242)`;
      expect(await running).toMatchObject({ superseded: true });
      await expectNothingOf(feed, p);
      expect(await outcomes(feed.id)).toEqual(["superseded"]);
    } finally {
      await block`SELECT pg_advisory_unlock_all()`;
      block.release();
      await sql`DROP FUNCTION conditions.pause_write CASCADE`;
    }
  });

  it("does not renew freshness by a not-modified answer to a request of before", async () => {
    const changeNothing = async () => {};
    for (const [operator, meanwhile, renewed] of [
      ["race-same", changeNothing, true],
      ["race-withdrawn", (feed: CatalogFeed) => deny(feed), false],
    ] as const) {
      const feed = polledFeed(operator);
      await syncSources(sql, [feed]);
      await approveFeed(sql, feed);
      await sql`TRUNCATE conditions.federation_outbox`;
      let conditional = false;
      const p = await poller(feed, async (init) => {
        if (new Headers(init?.headers).get("if-none-match") !== '"v1"') return answer(station("a"));
        conditional = true;
        await meanwhile(feed);
        return new Response(null, { status: 304 });
      });
      await p.poll(at(0));
      const before = await statusOf(feed);
      const fetched = { ...p.roles.lastFetchedAt };
      const result = await p.poll(at(20));
      expect(conditional).toBe(true);
      const after = await statusOf(feed);
      if (renewed) {
        expect(result.outcome).toBe("validated_unchanged");
        expect(after!["accepted_attempt"]).not.toBe(before!["accepted_attempt"]);
      } else {
        expect(result).toMatchObject({ superseded: true });
        expect(after).toEqual(before);
        expect(p.roles.lastFetchedAt).toEqual(fetched);
      }
    }
  });

  it("neither fails nor renews the status of a feed that was withdrawn, whatever its publisher answers", async () => {
    for (const [operator, body] of [
      ["race-error", new Response("down", { status: 503 })],
      ["race-garbage", new Response("not json", { headers: { "content-type": "text/plain" } })],
    ] as const) {
      const feed = polledFeed(operator);
      await syncSources(sql, [feed]);
      await approveFeed(sql, feed);
      const p = await poller(feed, async () => {
        await deny(feed);
        return body;
      });
      expect(await p.poll(at(0))).toMatchObject({ superseded: true });
      expect(await statusOf(feed)).toBeUndefined();
      expect(await outcomes(feed.id)).toEqual(["superseded"]);
    }
  });

  it("changes nothing once its lease lapsed, although nobody took the role", async () => {
    const feed = polledFeed("race-lapsed");
    await approveFeed(sql, feed);
    const p = await poller(feed, async () => {
      await lapse();
      return answer(station("a"));
    });
    expect(await p.poll(at(0))).toMatchObject({ superseded: true });
    await expectNothingOf(feed, p);
    expect(await p.poll(at(20))).toMatchObject({ refused: { reason: "not_owner" } });
    expect(p.requests).toHaveLength(1);
  });

  it("is not taken for its successor's when the definition went and came back", async () => {
    const a = polledFeed("race-aba");
    const b = polledFeed("race-aba", { url: "https://example.test/race-aba/v2" });
    await approveFeed(sql, a);
    const p = await poller(a, async () => {
      await approveFeed(other, b);
      await approveFeed(other, a);
      return answer(station("a"));
    });
    expect(await p.poll(at(0))).toMatchObject({ superseded: true });
    await expectNothingOf(a, p);
    // A poll admitted now is the feed's, though it looks just as the first one did.
    const next = await poller(a, () => answer(station("a")));
    expect(await next.poll(at(1))).toMatchObject({ outcome: "changed" });
    expect(await outcomes(a.id)).toEqual(["superseded", "changed"]);
  });

  it("does not begin with a definition or timing other than the approved one", async () => {
    const approved = polledFeed("race-timing", { cadenceSec: 600 });
    await approveFeed(sql, approved);
    for (const feed of [
      polledFeed("race-timing", { cadenceSec: 900 }),
      polledFeed("race-timing", { cadenceSec: 600, url: "https://example.test/elsewhere" }),
    ]) {
      const p = await poller(feed, () => answer(station("a")));
      expect(await p.poll(at(0))).toMatchObject({ refused: { reason: "outdated" } });
      expect(p.requests).toEqual([]);
    }
    // Nor does the process of the other role.
    const p = await poller(approved, () => answer(station("a")), await testAuthority(sql, "heavy"));
    expect(await p.poll(at(0))).toMatchObject({ refused: { reason: "not_approved" } });
    expect(await outcomes(approved.id)).toEqual([]);
  });

  it("follows no redirect and asks for nothing more once its approval ended", async () => {
    const feed = polledFeed("race-redirect");
    await syncSources(sql, [feed]);
    await approveFeed(sql, feed);
    let denied = false;
    const p = await poller(feed, async () => {
      if (denied) await deny(feed);
      return p.requests.length % 2 === 1
        ? new Response(null, {
            status: 302,
            headers: { location: `${feed.endpoints["main"]!.url}/2` },
          })
        : answer(station("a"));
    });
    expect(await p.poll(at(0))).toMatchObject({ outcome: "changed" });
    expect(p.requests).toHaveLength(2);
    denied = true;
    expect(await p.poll(at(20))).toMatchObject({ superseded: true });
    expect(p.requests).toHaveLength(3);
    // The request that was refused left no reservation behind, and the one before it ended.
    expect(await sql`SELECT 1 FROM conditions.dispatch_reservation`).toHaveLength(0);
  });

  it("stops at once when its process follows the change", async () => {
    const feed = polledFeed("race-retired");
    await approveFeed(sql, feed);
    const retired = new AbortController();
    const held = heldBack();
    const p = await poller(feed, held.respond);
    const running = p.poll(at(0), { retired: retired.signal });
    await held.out;
    retired.abort(new Error("read another way now"));
    expect(await running).toMatchObject({ superseded: true });
    await expectNothingOf(feed, p);
  });
});

describe("a source that is handed to a peer and back", () => {
  const PEER = "peer.example.org";
  const choose = (feed: CatalogFeed, origin: string | null, alias?: string) =>
    switchAuthority(other, {
      sourceId: alias ?? feed.id,
      ...(alias === undefined ? {} : { aliases: [feed.id] }),
      origin,
      by: "test",
      now: new Date().toISOString(),
    });
  const approval = async (feed: CatalogFeed) =>
    (
      await sql<{ blocked: string | null; generation: number }[]>`
        SELECT blocked, generation FROM conditions.source_approval WHERE source_id = ${feed.id}`
    )[0];

  it("is fetched by nobody here from the switch on, work under way included", async () => {
    const feed = polledFeed("race-switched");
    await approveFeed(sql, feed);
    const held = heldBack();
    const p = await poller(feed, held.respond);
    const running = p.poll(at(0));
    await held.out;
    await choose(feed, PEER);
    held.give(answer(station("a")));
    expect(await running).toMatchObject({ superseded: true });
    await expectNothingOf(feed, p);

    // Nor does a process that still has it on its plan begin again.
    await settleAll();
    await p.poll(at(20));
    expect(p.requests).toHaveLength(1);
    expect(await statusOf(feed)).toBeUndefined();
    expect((await approval(feed))?.blocked).toBe("received");
  });

  it("gives work admitted before nothing back when it returns, and is fetched again", async () => {
    const feed = polledFeed("race-returned");
    await approveFeed(sql, feed);
    const held = heldBack();
    const p = await poller(feed, held.respond);
    const running = p.poll(at(0));
    await held.out;
    const before = await approval(feed);
    await choose(feed, PEER);
    await choose(feed, null);
    const after = await approval(feed);
    expect(after).toMatchObject({ blocked: null });
    expect(after?.generation).toBe((before?.generation ?? 0) + 2);
    held.give(answer(station("old")));
    expect(await running).toMatchObject({ superseded: true });
    await expectNothingOf(feed, p);

    await settleAll();
    const again = await poller(feed, () => answer(station("new")));
    expect(await again.poll(at(20))).toMatchObject({ outcome: "changed" });
    expect(await stored(feed)).toEqual(["new"]);
  });

  it("is one source under every name it has here", async () => {
    const feed = polledFeed("race-alias");
    await approveFeed(sql, feed);
    await choose(feed, PEER, "race-alias-of-the-peers");
    const p = await poller(feed, () => answer(station("a")));
    await p.poll(at(0));
    expect(p.requests).toEqual([]);
    expect(await statusOf(feed)).toBeUndefined();
  });

  it("stays as its operator left it when it returns: what was paused is paused", async () => {
    const feed = polledFeed("race-paused");
    await approveFeed(sql, feed);
    await sql`UPDATE conditions.source_approval SET blocked = 'paused' WHERE source_id = ${feed.id}`;
    await choose(feed, PEER);
    await choose(feed, null);
    expect((await approval(feed))?.blocked).toBe("paused");
  });
});

describe("a publication under a permit that ended", () => {
  const source = { id: "race-publication", freshnessWindowSec: 900 };
  const input = (poll: publish.PollIdentity) => ({
    poll,
    now: at(0),
    durationMs: 1,
    rejected: 0,
    model: publish.writeModel({ registry, instanceId: INSTANCE }),
  });
  const none = { features: [], observations: [], offers: [], situations: [] };
  it.each([
    [
      "situations",
      (poll: publish.PollIdentity) =>
        publish.publishSituations(sql, source, { ...input(poll), whole: true, situations: [] }),
    ],
    [
      "flows",
      (poll: publish.PollIdentity) =>
        publish.publishFlows(sql, source, {
          ...input(poll),
          situationsComplete: true,
          featuresComplete: false,
          output: none,
        }),
    ],
    [
      "features",
      (poll: publish.PollIdentity) =>
        publish.publishFeatures(sql, source, {
          ...input(poll),
          whole: { features: true, offers: true, states: false },
          output: none,
        }),
    ],
    [
      "readings",
      (poll: publish.PollIdentity) =>
        publish.publishReadings(sql, source, {
          ...input(poll),
          statesComplete: false,
          observations: [],
        }),
    ],
  ])("commits nothing of %s", async (_what, publication) => {
    const poll = await pollOf(sql, source, at(0));
    await other`UPDATE conditions.source_approval SET epoch = epoch + 1 WHERE source_id = ${source.id}`;
    await expect(publication(poll)).rejects.toThrow(WorkSuperseded);
    expect(await statusOf(source)).toBeUndefined();
    expect(await outcomes(source.id)).toEqual(["running"]);
    // The same under the authority that stands.
    await closeAbandonedAttempts(sql);
    await publication(await pollOf(sql, source, at(1)));
    expect(await statusOf(source)).toBeDefined();
  });
});

describe("an abandoned poll and its successor", () => {
  it("keeps the successor out while a request may be under way, and then loses to it", async () => {
    const feed = polledFeed("race-successor");
    await approveFeed(sql, feed);
    const held = heldBack();
    const old = await poller(feed, held.respond);
    const abandoned = old.poll(at(0));
    await held.out;

    const authority = await succeed();
    const next = await poller(feed, () => answer(station("new", "1.599")), authority);
    const early = await admitWork(authority, { feed, purpose: "poll", at: at(1) });
    expect(early).toMatchObject({ refused: { reason: "outstanding" } });
    const { refused } = early as { refused: { waitMs: number } };
    // The request's own deadline and a margin, by the database's clock.
    expect(refused.waitMs).toBeGreaterThan(30_000);
    expect(refused.waitMs).toBeLessThan(75_000);

    await settleAll();
    expect(await next.poll(at(1))).toMatchObject({ outcome: "changed" });
    const won = await statusOf(feed);
    held.give(answer(station("old"), station("older")));
    expect(await abandoned).toMatchObject({ superseded: true });
    expect(await stored(feed)).toEqual(["new"]);
    expect(await statusOf(feed)).toEqual(won);
    expect(old.roles.lastFetchedAt).toEqual({});
    expect(await outcomes(feed.id)).toEqual(["superseded", "changed"]);
    // The late answer ends its own reservation and no other's.
    expect(await sql`SELECT 1 FROM conditions.dispatch_reservation`).toHaveLength(0);
  });

  it("admits one of two processes that ask at the same moment", async () => {
    const feed = polledFeed("race-pair");
    await approveFeed(sql, feed);
    const authority = await testAuthority(sql);
    const both = await Promise.all(
      [sql, other].map((store) =>
        admitWork({ ...authority, store }, { feed, purpose: "poll", at: at(0) }),
      ),
    );
    expect(both.filter((a) => "permit" in a)).toHaveLength(1);
    expect(both.filter((a) => "refused" in a && a.refused.reason === "busy")).toHaveLength(1);
  });

  it("closes an attempt once, whoever is first", async () => {
    const feed = polledFeed("race-close");
    await approveFeed(sql, feed);
    const authority = await testAuthority(sql);
    const admission = await admitWork(authority, { feed, purpose: "poll", at: at(0) });
    const { permit } = admission as { permit: WorkPermit };
    await lapse();
    expect(await closeAbandonedAttempts(other)).toBe(1);
    expect(await closeAbandonedAttempts(sql)).toBe(0);
    await sql`UPDATE conditions.ingest_role_lease SET expires_at = now() + interval '1 hour'`;
    // Even with the role's lease back in force, the closed attempt commits nothing.
    await expect(sql.begin((tx) => guardEffects(tx, permit))).rejects.toThrow(WorkSuperseded);
    await expect(
      workGate(authority, permit).gate({ host: "example.test", timeoutMs: 1000 }),
    ).rejects.toThrow(WorkSuperseded);
  });
});

it("keeps nothing in memory for a role in doubt, whatever the database's clock says", async () => {
  const feed = polledFeed("doubt");
  await approveFeed(sql, feed);
  const authority = await testAuthority(sql);
  const admission = await admitWork(authority, { feed, purpose: "poll", at: at(0) });
  const { permit } = admission as { permit: WorkPermit };
  const held = { assured: true };
  carriedUnder(permit, held);
  await expect(assertPermit(sql, permit)).resolves.toBeUndefined();
  held.assured = false;
  await expect(assertPermit(sql, permit)).rejects.toThrow(WorkSuperseded);
});

it("remembers the end of another cell's request that was noted during an admission", async () => {
  const feed = onDemandFeed("noted");
  await approveFeed(sql, feed);
  const authority = await testAuthority(sql);
  const cell = (name: string) =>
    ({ feed, purpose: "cell", scope: `cell:${name}`, at: at(0) }) as const;
  /** A request of a cell whose end this process knows and its row does not say. */
  const ended = async (name: string) => {
    const { permit } = (await admitWork(authority, cell(name))) as { permit: WorkPermit };
    await workGate(authority, permit).gate({ host: "example.test", timeoutMs: 60_000 });
    await closeSuperseded(sql, permit);
    const [row] = await sql<{ id: string }[]>`
      SELECT id FROM conditions.dispatch_reservation WHERE scope = ${permit.scope}`;
    return Number(row!.id);
  };
  const [before, meanwhile] = [await ended("b"), await ended("c")];
  rememberSettled(feed.id, before);
  await admit(authority, async (tx, owner, options) => {
    const admission = await admitWorkIn(tx, owner, cell("a"), options);
    rememberSettled(feed.id, meanwhile);
    return admission;
  });
  for (const name of ["b", "c"]) {
    expect(await admitWork(authority, cell(name))).toHaveProperty("permit");
  }
});

describe("a request on the wire", () => {
  let server: Server;
  let url: string;
  const waiting: ServerResponse[] = [];
  beforeAll(async () => {
    server = createServer((_req, res) => waiting.push(res)).listen(0, "127.0.0.1");
    await new Promise((resolve) => server.once("listening", resolve));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/feed`;
  });
  afterAll(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });

  /** One admitted attempt with a real request at the server, by a process that then disappears. */
  async function requested(operator: string) {
    const feed = polledFeed(operator);
    await approveFeed(sql, feed);
    const authority = await testAuthority(sql);
    const admission = await admitWork(authority, { feed, purpose: "poll", at: at(0) });
    const { permit } = admission as { permit: WorkPermit };
    const work = workGate(authority, permit);
    const send = guardedFetch(undefined, {
      maxBytes: 1000,
      timeoutMs: 20_000,
      maxRedirects: 0,
      allowedHosts: new Set(["127.0.0.1"]),
      dispatch: work.gate,
    });
    const cut = new AbortController();
    const response = send(url, { signal: cut.signal });
    response.catch(() => {});
    await vi.waitFor(() => expect(waiting).toHaveLength(1));
    return { feed, authority, work, response, cut, server: waiting.shift()! };
  }

  it("outlives its owner: the role is not given up, nor the source asked again, until it ended", async () => {
    const r = await requested("wire-owner");
    expect(await releaseRole(sql, r.authority.owner)).toBe(false);
    const successor = await succeed();
    const ask = () => admitWork(successor, { feed: r.feed, purpose: "poll", at: at(1) });
    expect(await ask()).toMatchObject({ refused: { reason: "outstanding" } });
    // Closing its attempt does not end it.
    expect(await outcomes(r.feed.id)).toEqual(["superseded"]);
    expect(await ask()).toMatchObject({ refused: { reason: "outstanding" } });

    r.server.end("late");
    expect(await (await r.response).text()).toBe("late");
    await r.work.drained();
    expect(await ask()).toHaveProperty("permit");
  });

  it("counts as under way until its deadline when it was cut off", async () => {
    const r = await requested("wire-cut");
    r.cut.abort(new Error("stopped"));
    await expect(r.response).rejects.toThrow("stopped");
    await r.work.drained();
    const successor = await succeed();
    const ask = () => admitWork(successor, { feed: r.feed, purpose: "poll", at: at(1) });
    expect(await ask()).toMatchObject({ refused: { reason: "outstanding" } });
    await settleAll();
    expect(await ask()).toHaveProperty("permit");
    r.server.destroy();
  });

  it("charges a retry and an unanswered request across a role change until the next UTC day", async () => {
    const feed = { ...polledFeed("daily-retry"), requestLimits: { perDay: 2 } };
    await approveFeed(sql, feed);
    const begin = async (authority: WorkAuthority) => {
      const admission = await admitWork(authority, { feed, purpose: "poll", at: at(0) });
      if (!("permit" in admission)) throw new Error("expected admission");
      return workGate(authority, admission.permit);
    };
    const first = await begin(await testAuthority(sql));
    const request = { host: "example.test", timeoutMs: 1000 };
    const done = await first.gate(request);
    done(new Response(null, { status: 503 }), 0);
    await first.drained();
    // The retry may have reached the publisher. Its owner disappears before settlement.
    await first.gate(request);
    const successor = await succeed();
    await settleAll();
    const next = await begin(successor);
    await expect(next.gate(request)).rejects.toThrow(/daily request limit/);
    const [day] = await sql`
      UPDATE conditions.provider_account SET opened_at = opened_at - interval '24 hours'
       WHERE key = ${`daily source ${feed.id}`} RETURNING requests`;
    expect(day?.requests).toBe(2);
    await expect(next.gate(request)).resolves.toBeTypeOf("function");
  });

  it("shares the final publisher request across feeds using the same account", async () => {
    const auth = { kind: "header-key" as const, credential: "@daily.key", header: "X-Key" };
    const authority = await testAuthority(sql);
    const reserve = async (name: string) => {
      const feed = { ...polledFeed(name), auth, requestLimits: { perDay: 1 } };
      await approveFeed(sql, feed);
      const admission = await admitWork(authority, { feed, purpose: "poll", at: at(0) });
      if (!("permit" in admission)) throw new Error("expected admission");
      return workGate(authority, admission.permit).gate({ host: "example.test", timeoutMs: 1000 });
    };
    const both = await Promise.allSettled([reserve("daily-a"), reserve("daily-b")]);
    expect(both.filter(({ status }) => status === "fulfilled")).toHaveLength(1);
    expect(both.find((r) => r.status === "rejected")?.reason.message).toMatch(
      /daily request limit/,
    );
    const counts = await sql`
      SELECT requests FROM conditions.provider_account
       WHERE key IN ('daily account daily', ${`daily source ${polledFeed("daily-a").id}`},
                     ${`daily source ${polledFeed("daily-b").id}`})`;
    expect(counts.map(({ requests }) => requests)).toEqual([1, 1]);
  });

  it("ends its own reservation, never one of a later request", async () => {
    const feed = polledFeed("wire-ids");
    await approveFeed(sql, feed);
    const authority = await testAuthority(sql);
    const admission = await admitWork(authority, { feed, purpose: "poll", at: at(0) });
    const { gate } = workGate(authority, (admission as { permit: WorkPermit }).permit);
    await gate({ host: "one", timeoutMs: 1000 });
    const [first] = await sql<{ id: string }[]>`SELECT id FROM conditions.dispatch_reservation`;
    await gate({ host: "two", timeoutMs: 1000 });
    await settleDispatch(sql, Number(first!.id));
    await settleDispatch(sql, Number(first!.id));
    expect([...(await sql`SELECT host FROM conditions.dispatch_reservation`)]).toEqual([
      { host: "two" },
    ]);
  });
});

describe("work beside the polls", () => {
  it("keeps background jobs and already admitted work on hold until recovery resumes", async () => {
    const authority = await testAuthority(sql);
    const feed = polledFeed("held");
    await approveFeed(sql, feed);
    const admission = await admitWork(authority, { feed, purpose: "poll", at: at(0) });
    if (!("permit" in admission)) throw new Error("expected a poll before the hold");
    const { permit } = admission;
    const run = vi.fn(async () => "ran");
    const start = () => runJob({ sql, authority, fetch }, { name: "@road-graph" }, run);
    await sql`
      INSERT INTO conditions.instance_recovery (export_digest, exported_at, exported_revision, report)
      VALUES (${"a".repeat(64)}, now(), 1, '{}')`;
    try {
      await expect(start()).resolves.toBeUndefined();
      expect(run).not.toHaveBeenCalled();
      await expect(
        workGate(authority, permit).gate({ host: "example.test", timeoutMs: 1000 }),
      ).rejects.toThrow(WorkSuperseded);
      await expect(sql.begin((tx) => guardEffects(tx, permit))).rejects.toThrow(WorkSuperseded);
      await sql`UPDATE conditions.instance_recovery SET resumed_at = clock_timestamp()`;
      await expect(start()).resolves.toBe("ran");
    } finally {
      await sql`DELETE FROM conditions.instance_recovery`;
    }
  });

  it("does not start a request when its reservation was acknowledged too late", async () => {
    const feed = polledFeed("late-commit");
    await approveFeed(sql, feed);
    const authority = await testAuthority(sql);
    const admission = await admitWork(authority, { feed, purpose: "poll", at: at(0) });
    if (!("permit" in admission)) throw new Error("expected an admitted poll");
    // A real commit, with the answer delayed beyond the ten seconds allowed
    // for sending and cancellation. The request's own deadline has not run.
    const now = performance.now.bind(performance);
    let elapsed = 0;
    vi.spyOn(performance, "now").mockImplementation(() => now() + elapsed);
    const store = new Proxy(sql, {
      get(target, key) {
        if (key !== "begin") return Reflect.get(target, key);
        return async (...args: unknown[]) => {
          const answer = await Reflect.apply(target.begin, target, args);
          elapsed += 10_600;
          return answer;
        };
      },
    });
    const { gate } = workGate({ ...authority, store }, admission.permit);
    await expect(gate({ host: "example.test", timeoutMs: 12_000 })).rejects.toThrow(WorkSuperseded);
    expect(elapsed).toBe(10_600);
  });

  it("commits a job's writes only while its process holds the role", async () => {
    const authority = await testAuthority(sql);
    const write = (tx: postgres.TransactionSql) =>
      tx`INSERT INTO conditions.job_probe VALUES ('ran')`;
    const ran = async () => (await sql`SELECT 1 FROM conditions.job_probe`).length;
    let successor: WorkAuthority | undefined;
    const result = await runJob(
      { sql, authority, fetch },
      { name: "@osm-maxspeed" },
      async ({ commit }) => {
        // The same job elsewhere is not started beside it.
        expect(
          await runJob(
            { sql: other, authority, fetch },
            { name: "@osm-maxspeed" },
            async () => "twice",
          ),
        ).toBeUndefined();
        successor = await succeed();
        await commit(write);
        return "done";
      },
    );
    expect(result).toBeUndefined();
    expect(await ran()).toBe(0);
    expect(await outcomes("@osm-maxspeed")).toEqual(["superseded"]);

    expect(
      await runJob(
        { sql, authority: successor!, fetch },
        { name: "@osm-maxspeed" },
        async ({ commit }) => {
          await commit(write);
          return "done";
        },
      ),
    ).toBe("done");
    expect(await ran()).toBe(1);
  });

  it("records no skipped tick for a process that lost its role", async () => {
    const { owner } = await testAuthority(sql);
    await succeed();
    await expect(
      recordUnpolled(sql, owner, "race-skip", {
        outcome: "skipped_overlap",
        freshnessWindowSec: 900,
      }),
    ).rejects.toThrow(WorkSuperseded);
    expect(await outcomes("race-skip")).toEqual([]);
  });
});
