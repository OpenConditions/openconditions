import { readFileSync } from "node:fs";
import { createFetchState } from "@openconditions/ingest-framework";
import { productionRegistry } from "@openconditions/model-registry";
import {
  ensureObservationPartitions,
  retentionClasses,
  syncSources,
} from "@openconditions/storage";
import { createTestDatabase, type TestDatabase } from "@openconditions/test-database";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { pollKey } from "../acquisition/execution.js";
import { claimRole, LEASE_TIMING, releaseRole } from "../authority/lease.js";
import { FeedJob, type FeedMemory } from "../feed-job.js";
import { FeedStatusStore } from "../feed-status.js";
import { createRoleState, type RunResult, runSource as scheduledPoll } from "../pipeline/run.js";
import { approveFeed, runSource } from "./helpers/authority.js";
import { repoFeed } from "./helpers/catalog.js";
import { lastAttempt } from "./helpers/fuel-poll.js";

/**
 * The charge-point database of Baden-Württemberg, polled as the service polls
 * it. Its totals count what it lists, so a location listed twice stands in the
 * place of one that is not listed.
 */
type Item = Record<string, unknown> & { id: number };

const fixture = (name: string): Item[] =>
  JSON.parse(
    readFileSync(
      new URL(
        `../../../../packages/ocpi/src/__tests__/fixtures/ocpdb-${name}.json`,
        import.meta.url,
      ),
      "utf8",
    ),
  ).items;

const feed = repoFeed("de-bw-mobidata-charging");
const registry = productionRegistry();
const START = Date.parse("2026-10-06T03:00:00Z");
const DAY = 86_400_000;

let db: TestDatabase;
const jobs: FeedJob[] = [];
beforeEach(async () => {
  db = await createTestDatabase();
  await ensureObservationPartitions(db.sql, {
    now: new Date(START),
    classes: retentionClasses(registry),
  });
  await syncSources(db.sql, [feed]);
  vi.spyOn(console, "warn").mockImplementation(() => {});
}, 120_000);
afterEach(async () => {
  for (const job of jobs.splice(0)) job.stop();
  vi.restoreAllMocks();
  await db?.close();
}, 30_000);

function harness(live?: (since: string | null, url: URL) => Response) {
  const answers: Record<string, readonly unknown[]> = {
    locations: fixture("locations"),
    tariffs: fixture("tariffs"),
    "tariff-associations": fixture("associations"),
    sources: fixture("sources"),
    evses: [],
  };
  const roles = createRoleState();
  const fetchState = createFetchState();
  const fetch: typeof globalThis.fetch = async (input) => {
    const url = new URL(String(input));
    if (live && url.pathname.endsWith("/evses"))
      return live(url.searchParams.get("last_updated_since"), url);
    const items = answers[url.pathname.split("/").pop()!]!;
    return Response.json({ items, total_count: items.length });
  };
  const poll = (at: number) =>
    runSource(feed, {
      sql: db.sql,
      roles,
      fetchState,
      fetch,
      lookup: async () => [{ address: "93.184.216.34", family: 4 }],
      now: () => new Date(at).toISOString(),
      model: { registry, instanceId: "test.local" },
    });
  return { answers, poll, roles, fetchState, fetch };
}

/** Reclaim the real lease after a handoff, with only this worker's parked answers. */
async function worker(holder: string, fetch: typeof globalThis.fetch, memory?: FeedMemory) {
  const { sql } = db;
  const owner = await claimRole(
    sql,
    { role: "primary", holder, compatibility: "test" },
    {
      ...LEASE_TIMING,
      durationMs: 120_000,
    },
  );
  if (!owner) throw new Error("could not take over");
  let now = START;
  const poll: { result?: RunResult } = {};
  const job = new FeedJob(
    feed,
    {
      sql,
      statusStore: new FeedStatusStore(),
      deps: {
        sql,
        authority: { owner, assured: true, signal: new AbortController().signal, store: sql },
        fetch,
        fetchState: createFetchState(),
        lookup: async () => [{ address: "93.184.216.34", family: 4 }],
        now: () => new Date(now).toISOString(),
        model: { registry, instanceId: "test.local" },
      },
      runSource: async (src, deps) => {
        poll.result = await scheduledPoll(src, deps);
        return poll.result;
      },
    },
    memory,
  );
  jobs.push(job);
  return {
    async tick(minute: number) {
      now = START + minute * 60_000;
      delete poll.result;
      await job.trigger();
      const result = poll.result as RunResult | undefined;
      if (!result) throw new Error("no scheduled result");
      return result;
    },
    async park() {
      const parked = job.retire("handoff");
      expect(await releaseRole(sql, owner)).toBe(true);
      // The next simulated tick is at least five minutes after the last send.
      await sql`UPDATE conditions.dispatch_reservation SET
        reserved_at = reserved_at - interval '5 minutes',
        settled_at = settled_at - interval '5 minutes',
        clear_at = clear_at - interval '5 minutes'
        WHERE source_id = ${feed.id} AND settled_at IS NOT NULL`;
      return parked;
    },
  };
}

const count = async (table: "feature" | "offer") =>
  (
    await db.sql<{ n: number }[]>`
      SELECT count(*)::int AS n FROM ${db.sql(`conditions.${table}`)}
       WHERE source_id = ${feed.id} AND tombstoned_at IS NULL`
  )[0]!.n;

const lastError = async () => (await lastAttempt(db.sql, feed.id)).error;

it("withdraws no location that a repeated one took the place of, and says why", async () => {
  const { answers, poll, roles } = harness();
  expect((await poll(START)).error).toBeUndefined();
  expect([await count("feature"), await count("offer")]).toEqual([3, 3]);

  const { statusIndex, payloads, lastFetchedAt } = roles;
  const [first, , third] = answers["locations"] as Item[];
  answers["locations"] = [first, first, third];
  const result = await poll(START + DAY);
  expect(result.outcome).toBe("partial");
  expect(roles.statusIndex).toBe(statusIndex);
  expect(roles.payloads).toBe(payloads);
  expect(roles.lastFetchedAt).toBe(lastFetchedAt);
  expect([await count("feature"), await count("offer")]).toEqual([3, 3]);
  expect(await lastError()).toBe("main: 1 of its 3 records came twice, so others may be missing");

  // The incomplete role stays due.
  expect((await poll(START + DAY + 3_600_000)).outcome).toBe("partial");
  expect(await lastError()).toContain("main: 1 of its 3 records came twice");

  // Without the repetition the same two locations are all there is, and the third has ended.
  answers["locations"] = [first, third];
  expect((await poll(START + 2 * DAY)).error).toBeUndefined();
  expect([await count("feature"), await lastError()]).toEqual([2, null]);
}, 60_000);

it("recovers a station change inside the gap left by a partial hourly list", async () => {
  const at = (minute: number) => START + minute * 60_000;
  const state = (uid: string, status: string, minute: number) => ({
    uid,
    status,
    status_last_updated: new Date(at(minute)).toISOString(),
  });
  const a = state("259994190", "AVAILABLE", -5);
  const b = state("259994189", "AVAILABLE", -5);
  const earlier = state(b.uid, "CHARGING", 4);
  const missed = state(b.uid, "OUTOFORDER", 30);
  const latest = async () => {
    const [row] = await db.sql<{ value: string }[]>`
      SELECT value_text AS value FROM conditions.observation_latest
       WHERE source_id = ${feed.id} AND template #>> '{subject,componentKey}' = ${b.uid}
         AND NOT (reading ? 'validUntil')`;
    return row?.value;
  };
  const bounds: string[] = [];
  let minute = 0;
  const { poll, roles } = harness((since) => {
    if (minute === 61) return new Response(null, { status: 304 });
    if (minute === 62) return new Response(null, { status: 503 });
    if (since) bounds.push(since);
    const changes = [earlier, missed].filter(
      ({ status_last_updated }) =>
        since &&
        Date.parse(status_last_updated) >= Date.parse(since) &&
        Date.parse(status_last_updated) <= at(minute),
    );
    // The changes endpoint reports the latest state of each EVSE once.
    // At 63 a bad answer instead counts both states of the same EVSE.
    const items = since
      ? minute === 63
        ? changes
        : changes.slice(-1)
      : minute === 60
        ? [a, a]
        : [a, b];
    return Response.json({ items, total_count: items.length });
  });
  const run = (when: number) => {
    minute = when;
    return poll(at(when));
  };
  expect((await run(0)).error).toBeUndefined();
  expect(await latest()).toBe("available");
  expect((await run(5)).error).toBeUndefined();
  expect(await latest()).toBe("charging");
  const { statusIndex, payloads, lastFetchedAt } = roles;
  expect((await run(60)).outcome).toBe("partial");
  expect((await run(61)).outcome).toBe("failed");
  expect((await run(62)).outcome).toBe("failed");
  expect((await run(63)).error).toMatch(/received 1 of the 2 records/);
  expect((await lastAttempt(db.sql, feed.id)).outcome).toBe("failed");
  expect(await latest()).toBe("charging");
  expect(roles.payloads).toBe(payloads);
  expect(roles.lastFetchedAt).toBe(lastFetchedAt);
  expect(roles.statusIndex).toBe(statusIndex);
  expect((await run(65)).error).toBeUndefined();
  expect(bounds.at(-1)).toBe("2026-10-06T03:04:00Z");
  expect(await latest()).toBe("out_of_order");
  expect(roles.lastFetchedAt.status).toBe(at(65));
  expect(roles.lastFetchedAt.changes).toBe(at(65));
  expect(roles.payloads.changes).toHaveLength(1);
}, 60_000);

it("retries a counted but withheld hourly list from the accepted delta boundary", async () => {
  const at = (minute: number) => START + minute * 60_000;
  const listed = ["262347503", "262347502", "262347501", "262347500", "259994189", "259994190"].map(
    (uid) => ({ uid, status: "AVAILABLE", status_last_updated: new Date(at(-5)).toISOString() }),
  );
  const missed = {
    uid: "259994189",
    status: "CHARGING",
    status_last_updated: new Date(at(30)).toISOString(),
  };
  let minute = 0;
  const bounds: string[] = [];
  const { poll, roles, answers, fetchState } = harness((since) => {
    if (since) bounds.push(since);
    const items = since
      ? minute === 65 && Date.parse(since) <= at(30)
        ? [missed]
        : []
      : minute === 60 || minute >= 125
        ? listed.slice(0, 2)
        : listed;
    return Response.json(
      { items, total_count: items.length },
      { headers: { etag: `"${minute}"` } },
    );
  });
  // Only the live endpoint states the EVSEs' status.
  for (const location of answers["locations"] as { evses: { status: string }[] }[])
    for (const evse of location.evses) evse.status = "STATIC";
  const run = (when: number) => {
    minute = when;
    return poll(at(when));
  };
  const live = async () => db.sql`
    SELECT value_text FROM conditions.observation_latest
     WHERE source_id = ${feed.id} AND NOT (reading ? 'validUntil')`;
  expect((await run(0)).error).toBeUndefined();
  expect(await live()).toHaveLength(6);
  expect((await run(5)).error).toBeUndefined();
  const { payloads, lastFetchedAt, statusIndex } = roles;
  const validators = new Map(fetchState.conditional);
  expect((await run(60)).withheld).toBe(4);
  expect(roles.payloads).toBe(payloads);
  expect(roles.statusIndex).toBe(statusIndex);
  expect(roles.lastFetchedAt).toBe(lastFetchedAt);
  expect(fetchState.conditional).toEqual(validators);
  expect(await live()).toHaveLength(6);
  expect((await run(65)).error).toBeUndefined();
  expect(bounds.slice(-2)).toEqual(["2026-10-06T03:04:00Z", "2026-10-06T03:04:00Z"]);
  expect(await live()).toContainEqual({ value_text: "charging" });
  expect(roles.lastFetchedAt).toMatchObject({ status: at(65), changes: at(65) });

  for (const when of [125, 130]) {
    expect((await run(when)).withheld).toBe(4);
    expect(roles.lastFetchedAt).toMatchObject({ status: at(65), changes: at(65) });
  }
  expect((await run(135)).withheld).toBeUndefined();
  expect(bounds.slice(-3)).toEqual(Array(3).fill("2026-10-06T04:04:00Z"));
  expect(roles.lastFetchedAt).toMatchObject({ status: at(135), changes: at(135) });
  expect(await live()).toHaveLength(2);
}, 60_000);

it.each(["withheld list", "failed second page"])(
  "replays scheduled changes after a %s without spending the hourly interval again",
  async (failure) => {
    await approveFeed(db.sql, feed);
    const at = (minute: number) => START + minute * 60_000;
    const when = (minute: number) => new Date(at(minute)).toISOString();
    const listed = [
      "262347503",
      "262347502",
      "262347501",
      "262347500",
      "259994189",
      "259994190",
    ].map((uid) => ({ uid, status: "AVAILABLE", status_last_updated: when(-5) }));
    const lostPage = failure === "failed second page";
    const last = lostPage ? 55 : 5;
    const missed = {
      uid: "259994189",
      status: "CHARGING",
      status_last_updated: when(lostPage ? 58 : 30),
    };
    const hourly: number[] = [];
    const changes: string[] = [];
    let minute = 0;
    let secondPage = false;
    const { answers, fetch } = harness((since, url) => {
      if (!since) {
        hourly.push(minute);
        const items = minute === 60 && !lostPage ? listed.slice(0, 2) : listed;
        return Response.json({ items, total_count: items.length });
      }
      if (url.searchParams.has("page")) {
        secondPage = true;
        return new Response(null, { status: 503 });
      }
      changes.push(since);
      if (minute === 60 && lostPage) {
        return Response.json({
          items: [listed[0]],
          total_count: 2,
          next_path: `${url.pathname}${url.search}&page=1`,
        });
      }
      const items =
        minute === 65 && Date.parse(since) <= Date.parse(missed.status_last_updated)
          ? [missed]
          : [];
      return Response.json({ items, total_count: items.length });
    });
    for (const location of answers["locations"] as { evses: { status: string }[] }[])
      for (const evse of location.evses) evse.status = "STATIC";
    const live = async () => db.sql`
      SELECT value_text FROM conditions.observation_latest
       WHERE source_id = ${feed.id} AND NOT (reading ? 'validUntil')`;
    const starts = async () => db.sql`
      SELECT opened_at, accepted_attempt_id FROM conditions.provider_account
       WHERE key IN (${pollKey(feed, "status")}, ${pollKey(feed, "changes")}) ORDER BY key`;

    const first = await worker("first", fetch);
    for (minute = 0; minute <= last; minute += 5) {
      expect((await first.tick(minute)).outcome).toBe("changed");
    }
    const before = await starts();
    expect(before).toHaveLength(2);
    expect(before.every((row) => row.accepted_attempt_id !== null)).toBe(true);
    minute = 60;
    const rejected = await first.tick(minute);
    if (lostPage) {
      expect(secondPage).toBe(true);
      expect(rejected.error).toContain("503");
    } else {
      expect(rejected.withheld).toBe(4);
    }
    expect(await starts()).toEqual(before.map((row) => ({ ...row, opened_at: new Date(at(60)) })));
    expect(await live()).toHaveLength(6);
    expect((await first.tick(61)).notDue).toBe(true);
    let owner = first;
    if (lostPage) {
      const parked = await first.park();
      const cold = await worker("cold", fetch);
      await cold.tick(65);
      expect(hourly).toEqual([0, 60]);
      await cold.park();
      owner = await worker("first", fetch, parked);
    }
    minute = 65;
    expect((await owner.tick(minute)).outcome).toBe("changed");
    expect(hourly).toEqual([0, 60]);
    expect(changes.slice(-2)).toEqual(Array(2).fill(when(last - 1).replace(".000Z", "Z")));
    expect(await live()).toContainEqual({ value_text: "charging" });
    const parked = await owner.park();
    expect(parked.roles.lastFetchedAt).toMatchObject({ status: at(0), changes: at(65) });
    expect(parked.roles.statusIndex).toBeDefined();

    // A successor that actually publishes a new base invalidates the parked
    // one. Returning to the original owner cannot rejoin it to later deltas.
    const next = await worker("second", fetch);
    minute = 1440;
    expect((await next.tick(minute)).outcome).toBe("changed");
    await next.park();
    const back = await worker("first", fetch, parked);
    const requests = changes.length;
    minute += 5;
    await back.tick(minute);
    expect(changes).toHaveLength(requests);
    expect(hourly).toEqual([0, 60, 1440]);
  },
  90_000,
);
