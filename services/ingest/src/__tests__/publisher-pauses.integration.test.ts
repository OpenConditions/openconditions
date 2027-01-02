import type { CatalogFeed } from "@openconditions/ingest-framework";
import { createTestDatabase, type TestDatabase } from "@openconditions/test-database";
import type postgres from "postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { workGate } from "../authority/dispatch.js";
import { claimRole, releaseRole, type WorkAuthority } from "../authority/lease.js";
import { notePause, pauseOfRequest, refusalPauseMs, storePauses } from "../authority/pause.js";
import type { Admission, WorkPermit } from "../authority/permit.js";
import { storedAccounts } from "../authority/provider-account.js";
import { carryOut } from "../authority/work.js";
import { admitWork, approveFeed } from "./helpers/authority.js";
import { onDemandFeed } from "./helpers/on-demand.js";

vi.mock("../domains.js", async (importOriginal) => {
  const { mockOnDemandDomain } = await import("./helpers/on-demand.js");
  return mockOnDemandDomain(importOriginal);
});

/** A refusal with a pause holds for whom its publisher counted, whoever asks next. */

const AT = "2030-01-01T00:00:00.000Z";
let db: TestDatabase;
let sql: postgres.Sql;

beforeAll(async () => {
  db = await createTestDatabase({ pool: { max: 4 } });
  sql = db.sql;
}, 60_000);
beforeEach(async () => {
  await sql`TRUNCATE conditions.ingest_role_lease, conditions.source_approval,
    conditions.source_poll_attempt, conditions.dispatch_reservation, conditions.provider_account`;
});
afterAll(() => db?.close());

async function primary(holder = "first"): Promise<WorkAuthority> {
  const owner = await claimRole(sql, { role: "primary", holder, compatibility: "c" });
  if (owner === undefined) throw new Error("the role was not free");
  return { owner, assured: true, signal: new AbortController().signal, store: sql };
}

/** The next process, once the one before gave its role up. */
async function handover(from: WorkAuthority): Promise<WorkAuthority> {
  expect(await releaseRole(sql, from.owner)).toBe(true);
  return primary("next");
}

const feedOf = (operator: string, url: string, over: Parameters<typeof onDemandFeed>[1] = {}) =>
  onDemandFeed(operator, {
    homepage: "https://example.test",
    endpoints: { main: { url, cadenceSec: 900 } },
    ...over,
  });
const cellsOf = (name: string, host = "api.example.test", key = "") =>
  feedOf(name, `https://${host}/${name}?w={west}&s={south}&e={east}&n={north}${key}`);

const admitCell = (authority: WorkAuthority, feed: CatalogFeed, cell = "a") =>
  admitWork(authority, { feed, purpose: "cell", scope: `cell:${cell}`, at: AT });
const permitOf = (admission: Admission): WorkPermit => {
  if (!("permit" in admission)) throw new Error(JSON.stringify(admission));
  return admission.permit;
};

const refusal = (headers: Record<string, string>, status = 429) =>
  new Response(null, { status, headers });

/** Asks `host` for one cell of `feed` and has it refused. */
async function refused(
  authority: WorkAuthority,
  feed: CatalogFeed,
  host: string,
  answer = refusal({ "retry-after": "120" }),
) {
  const permit = permitOf(await admitCell(authority, feed));
  const { gate, drained } = workGate(authority, permit);
  (await gate({ host, timeoutMs: 1_000 }))?.(answer);
  await drained();
  await sql`UPDATE conditions.source_poll_attempt SET outcome = 'failed'`;
}

const waitOf = (admission: Admission): number | undefined =>
  "refused" in admission && admission.refused.reason === "paused"
    ? admission.refused.waitMs
    : undefined;
/** The database's clock goes on by `seconds`, or back. */
const pass = (seconds: number) => sql`
  UPDATE conditions.provider_account SET
    opened_at = opened_at - make_interval(secs => ${seconds}),
    not_before = not_before - make_interval(secs => ${seconds})`;

describe("a publisher that asks for a pause", () => {
  it("is asked for no other cell either, by this process or the next", async () => {
    // By the host as its requests are counted: with its port.
    const feed = cellsOf("cells", "api.example.test:8443");
    await approveFeed(sql, feed);
    const first = await primary();
    await refused(first, feed, "api.example.test:8443");
    for (const cell of ["a", "b"]) {
      expect(waitOf(await admitCell(first, feed, cell))).toBeGreaterThan(110_000);
    }
    const next = await handover(first);
    for (const cell of ["a", "b"]) {
      expect(waitOf(await admitCell(next, feed, cell))).toBeGreaterThan(110_000);
    }
    await pass(121);
    expect(await admitCell(next, feed, "b")).toHaveProperty("permit");
  });

  it("is asked by no other feed of the same host or the same account", async () => {
    const key = "&key=${@shared.key}";
    const asked = cellsOf("asked", "api.example.test", key);
    const sameHost = cellsOf("samehost");
    const sameAccount = cellsOf("sameaccount", "elsewhere.example.test", key);
    const neither = cellsOf("neither", "elsewhere.example.test");
    const feeds = [asked, sameHost, sameAccount, neither];
    for (const feed of feeds) await approveFeed(sql, feed);
    const first = await primary();
    await refused(first, asked, "api.example.test");
    const next = await handover(first);
    const waits = await Promise.all(feeds.map((feed) => admitCell(next, feed)));
    expect(waits.map((admission) => waitOf(admission) !== undefined)).toEqual([
      true,
      true,
      true,
      false,
    ]);
  });

  it("holds a role back and not the other hosts of a feed", async () => {
    const feed = feedOf("hosts", "https://sites.example.test/all", {
      endpoints: {
        main: { url: "https://sites.example.test/all", cadenceSec: 900 },
        status: { url: "https://live.example.test/all", cadenceSec: 900 },
      },
    });
    await approveFeed(sql, feed);
    const authority = await primary();
    await refused(authority, feed, "live.example.test");
    const permit = permitOf(await admitCell(authority, feed));
    const { gate } = workGate(authority, permit);
    await expect(gate({ host: "live.example.test", timeoutMs: 1_000 })).rejects.toThrow(
      /left alone/,
    );
    await expect(gate({ host: "sites.example.test", timeoutMs: 1_000 })).resolves.toBeDefined();
    // The request that was not sent is not reserved either.
    expect(await sql`SELECT host FROM conditions.dispatch_reservation`).toMatchObject([
      { host: "sites.example.test" },
    ]);
  });

  it("is not asked sooner because a later answer names a shorter pause", async () => {
    const feed = cellsOf("shorter");
    await approveFeed(sql, feed);
    const authority = await primary();
    const permit = permitOf(await admitCell(authority, feed));
    const { gate, drained } = workGate(authority, permit);
    const both = [
      await gate({ host: "api.example.test", timeoutMs: 1_000 }),
      await gate({ host: "api.example.test", timeoutMs: 1_000 }),
    ];
    both[0]?.(refusal({ "retry-after": "600" }, 503));
    both[1]?.(refusal({ "retry-after": "10" }));
    await drained();
    const asked = { hosts: ["API.example.test"], accounts: [] };
    expect(await pauseOfRequest(sql, asked)).toBeGreaterThan(590_000);
  });

  it("is left alone although the database was away when it asked", async () => {
    const feed = cellsOf("away");
    await approveFeed(sql, feed);
    const authority = await primary();
    let away = false;
    const store = new Proxy(sql, {
      apply: (target, self, args) =>
        away && typeof args[0] !== "string"
          ? Promise.reject(new Error("away"))
          : Reflect.apply(target, self, args),
    });
    const permit = permitOf(await admitCell(authority, feed));
    const { gate, drained } = workGate({ ...authority, store }, permit);
    const settled = await gate({ host: "api.example.test", timeoutMs: 1_000 });
    away = true;
    settled?.(refusal({ "retry-after": "120" }));
    await drained();
    expect(await sql`SELECT 1 FROM conditions.provider_account`).toHaveLength(0);
    away = false;
    await expect(gate({ host: "api.example.test", timeoutMs: 1_000 })).rejects.toThrow(
      /left alone/,
    );
    // And known to every process from the next request on.
    expect(await sql`SELECT key FROM conditions.provider_account`).toMatchObject([
      { key: "host api.example.test" },
    ]);
  });

  it("is waited for where the pause is nearly over", async () => {
    const feed = cellsOf("nearly");
    await approveFeed(sql, feed);
    const authority = await primary();
    const permit = permitOf(await admitCell(authority, feed));
    const { gate } = workGate(authority, permit);
    (await gate({ host: "api.example.test", timeoutMs: 1_000 }))?.(refusal({ "retry-after": "1" }));
    const before = performance.now();
    await expect(gate({ host: "api.example.test", timeoutMs: 1_000 })).resolves.toBeDefined();
    expect(performance.now() - before).toBeGreaterThan(800);
  });

  it("is waited for by no work that has ended meanwhile, which pays for nothing either", async () => {
    const feed = cellsOf("ended");
    await approveFeed(sql, feed);
    const authority = await primary();
    const permit = permitOf(await admitCell(authority, feed));
    notePause({ hosts: ["api.example.test"], accounts: [] }, 1_500);
    const ended = new AbortController();
    const before = performance.now();
    const over = await carryOut({ sql, authority }, permit, {
      name: feed.id,
      ends: [ended.signal],
      run: async ({ gate }) => {
        setTimeout(() => ended.abort(new Error("the feed was paused")), 200);
        await gate({ host: "api.example.test", timeoutMs: 1_000 });
      },
    });
    expect(over).toEqual({ superseded: "the feed was paused" });
    expect(performance.now() - before).toBeLessThan(1_000);
    expect(await sql`SELECT 1 FROM conditions.dispatch_reservation`).toHaveLength(0);
  });

  it("means its own clock by a date, and no more than a day", () => {
    const date = "Fri, 01 Jan 2027 10:00:00 GMT";
    const until = "Fri, 01 Jan 2027 10:02:00 GMT";
    expect(refusalPauseMs(refusal({ "retry-after": until, date }))).toBe(120_000);
    expect(refusalPauseMs(refusal({ "retry-after": "999999999" }))).toBe(86_400_000);
    expect(refusalPauseMs(refusal({ "retry-after": "soon" }))).toBe(0);
    expect(refusalPauseMs(refusal({ "retry-after": "60" }, 500))).toBe(0);
  });
});

describe("a clock that is set back", () => {
  it("lengthens neither a pause nor a budget's window by more than itself", async () => {
    const feed = cellsOf("setback");
    await approveFeed(sql, feed);
    const authority = await primary();
    await refused(authority, feed, "api.example.test");
    const budget = { windowMs: 60_000, requests: 1, bytes: 10 };
    await storedAccounts(sql)("budget").charge(budget, 1);
    await pass(-30 * 86_400);
    const wait = waitOf(await admitCell(authority, feed));
    expect(wait).toBeGreaterThan(110_000);
    expect(wait).toBeLessThanOrEqual(121_000);
    await expect(storedAccounts(sql)("budget").charge(budget, 1)).rejects.toThrow(/budget/);
    await pass(122);
    expect(await admitCell(authority, feed)).toHaveProperty("permit");
    await expect(storedAccounts(sql)("budget").charge(budget, 1)).resolves.toBeUndefined();
  });

  it("lengthens no pause through the next one that is asked for", async () => {
    const feed = cellsOf("again");
    await approveFeed(sql, feed);
    const authority = await primary();
    await refused(authority, feed, "api.example.test");
    await pass(-30 * 86_400);
    // Nobody looked since, and the next refusal is stored beside the one of the clock before.
    notePause({ hosts: ["api.example.test"], accounts: [] }, 30_000);
    await storePauses(sql);
    await pass(122);
    expect(await admitCell(authority, feed)).toHaveProperty("permit");
  });

  it("lengthens no pause a provider's own account is told to keep", async () => {
    const account = storedAccounts(sql)("budget");
    await account.charge({ windowMs: 60_000, requests: 9, bytes: 10 }, 1);
    await account.pause(Date.now() + 60_000, 1);
    await pass(-30 * 86_400);
    expect((await account.read()).notBefore).toBeLessThan(Date.now() + 61_000);
    await pass(-30 * 86_400);
    const until = Date.now() + 45_000;
    await account.pause(until, 2);
    expect(await account.read()).toMatchObject({ notBefore: until, failures: 2 });
  });

  it("holds a role only for as long as a lease lasts", async () => {
    await primary();
    await sql`UPDATE conditions.ingest_role_lease SET expires_at = expires_at + interval '30 days'`;
    const claim = () => claimRole(sql, { role: "primary", holder: "next", compatibility: "c" });
    expect(await claim()).toBeUndefined();
    await sql`UPDATE conditions.ingest_role_lease SET expires_at = expires_at - interval '36 seconds'`;
    expect(await claim()).toMatchObject({ incarnation: 2 });
  });

  it("holds work back only for as long as a request may be under way", async () => {
    const feed = cellsOf("wire");
    await approveFeed(sql, feed);
    const authority = await primary();
    const permit = permitOf(await admitCell(authority, feed));
    await workGate(authority, permit).gate({ host: "api.example.test", timeoutMs: 20_000 });
    await sql`UPDATE conditions.source_poll_attempt SET outcome = 'failed'`;
    const shift = (seconds: number) => sql`
      UPDATE conditions.dispatch_reservation SET
        reserved_at = reserved_at - make_interval(secs => ${seconds}),
        clear_at = clear_at - make_interval(secs => ${seconds})`;
    await shift(-30 * 86_400);
    const outstanding = await admitCell(authority, feed);
    expect(outstanding).toMatchObject({ refused: { reason: "outstanding" } });
    expect((outstanding as { refused: { waitMs: number } }).refused.waitMs).toBeLessThan(31_000);
    // The refusal kept what it found: the time counts from there.
    await shift(31);
    expect(await admitCell(authority, feed)).toHaveProperty("permit");
  });
});

it("leaves the minute of a stated rate free for a whole source, and only to whoever takes over", async () => {
  const feed = feedOf("rate", "https://rate.example.test/all", {
    requestLimits: { perMinute: 1 },
  });
  await approveFeed(sql, feed);
  const first = await primary();
  const poll = await admitWork(first, { feed, purpose: "poll", at: AT });
  const { gate, drained } = workGate(first, permitOf(poll));
  (await gate({ host: "rate.example.test", timeoutMs: 1_000 }))?.(new Response("ok"));
  await drained();
  await sql`UPDATE conditions.source_poll_attempt SET outcome = 'changed'`;
  expect(await admitWork(first, { feed, purpose: "poll", at: AT })).toHaveProperty("permit");
  await sql`UPDATE conditions.source_poll_attempt SET outcome = 'changed'`;
  const next = await handover(first);
  const baseline = { feed, purpose: "baseline", scope: "baseline", at: AT } as const;
  expect(await admitWork(next, baseline)).toMatchObject({ refused: { reason: "outstanding" } });
});

it.each(["missing", "failed"])(
  "protects the full minute after %s settlement and takeover",
  async (end) => {
    const feed = feedOf("uncertain", "https://rate.example.test/all", {
      requestLimits: { perMinute: 1 },
    });
    await approveFeed(sql, feed);
    const first = await primary();
    const poll = { feed, purpose: "poll", at: AT } as const;
    const permit = permitOf(await admitWork(first, poll));
    const { gate, drained } = workGate(first, permit);
    const request = { host: "rate.example.test", timeoutMs: 12_000 };
    const settled = await gate(request);
    if (end === "failed") {
      await sql`ALTER TABLE conditions.dispatch_reservation ADD CONSTRAINT refuse_settlement CHECK (settled_at IS NULL)`;
      try {
        settled?.(new Response("ok"));
        await drained();
      } finally {
        await sql`ALTER TABLE conditions.dispatch_reservation DROP CONSTRAINT refuse_settlement`;
      }
    }
    const shift = (seconds: number) => sql`
    UPDATE conditions.dispatch_reservation SET reserved_at=reserved_at-make_interval(secs=>${seconds}),
      clear_at=clear_at-make_interval(secs=>${seconds})`;
    await shift(36);
    await sql`UPDATE conditions.ingest_role_lease SET expires_at = now() - interval '6 seconds'`;
    const next = await primary("next");
    expect(
      await admitWork(next, { ...poll, purpose: "baseline", scope: "baseline" }),
    ).toMatchObject({ refused: { reason: "outstanding" } });
    expect(await admitWork(next, poll)).toMatchObject({ refused: { reason: "outstanding" } });
    await shift(25);
    expect(await admitWork(next, poll)).toMatchObject({ refused: { reason: "outstanding" } });
    await shift(10);
    const after = permitOf(await admitWork(next, poll));
    const allowed = workGate(next, after);
    (await allowed.gate(request))?.(new Response("ok"));
    await allowed.drained();
  },
);
