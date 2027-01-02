import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { SecretsKey } from "@openconditions/core/server";
import {
  PROTOCOL_VERSION,
  type PublisherContext,
  readCurrentPage,
  requestGrants,
} from "@openconditions/federation";
import { createFetchState } from "@openconditions/ingest-framework";
import { productionRegistry } from "@openconditions/model-registry";
import {
  ensureObservationPartitions,
  retentionClasses,
  syncSources,
} from "@openconditions/storage";
import {
  createTestDatabase,
  TEST_SECRETS_KEY,
  type TestDatabase,
} from "@openconditions/test-database";
import Fastify from "fastify";
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { registerApiRoutes } from "../api/routes.js";
import { claimRole, LEASE_TIMING, releaseRole } from "../authority/lease.js";
import { FeedJob, type FeedMemory } from "../feed-job.js";
import { FeedStatusStore } from "../feed-status.js";
import { createRoleState, type RunResult, runSource as scheduledPoll } from "../pipeline/run.js";
import { archiveReadiness } from "../setup/recovery.js";
import { approveFeed, runSource } from "./helpers/authority.js";
import { repoFeed } from "./helpers/catalog.js";
import { lastAttempt } from "./helpers/fuel-poll.js";
import { age as ageSource } from "./helpers/scheduled-worker.js";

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
const at = (minute: number) => START + minute * 60_000;
const when = (minute: number) => new Date(at(minute)).toISOString();
const listed = ["262347503", "262347502", "262347501", "262347500", "259994189", "259994190"].map(
  (uid) => ({ uid, status: "AVAILABLE", status_last_updated: when(-5) }),
);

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

type LiveEndpoint = (since: string | null, url: URL) => Response;

function harness(live?: LiveEndpoint) {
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

/** Only the live endpoint states the EVSEs' status. */
function liveOnly(live: LiveEndpoint) {
  const setup = harness(live);
  for (const location of setup.answers["locations"] as { evses: { status: string }[] }[])
    for (const evse of location.evses) evse.status = "STATIC";
  return setup;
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
/** The live states that are stored, which alone carry no end of their own. */
const states = async () =>
  (
    await db.sql<{ state: string }[]>`
      SELECT value_text AS state FROM conditions.observation_latest
       WHERE source_id = ${feed.id} AND NOT (reading ? 'validUntil')`
  ).map(({ state }) => state);

it("withdraws no location that a repeated one took the place of, and says why", async () => {
  const { answers, poll, roles } = harness();
  expect((await poll(START)).error).toBeUndefined();
  expect([await count("feature"), await count("offer")]).toEqual([3, 3]);

  const { main, tariffs } = roles.payloads;
  const [first, , third] = answers["locations"] as Item[];
  answers["locations"] = [first, first, third];
  // The list before it goes on, and what answered beside it is accepted.
  expect((await poll(START + DAY)).outcome).toBe("changed");
  expect(roles.payloads.main).toBe(main);
  expect(roles.lastFetchedAt.main).toBe(START);
  expect(roles.payloads.tariffs).not.toBe(tariffs);
  expect(roles.lastFetchedAt.tariffs).toBe(START + DAY);
  expect([await count("feature"), await count("offer")]).toEqual([3, 3]);
  const why = "main: 1 of its 3 records came twice, so others may be missing (held payload used)";
  expect(await lastError()).toBe(why);

  // The incomplete role stays due.
  await poll(START + DAY + 3_600_000);
  expect(roles.lastFetchedAt.main).toBe(START);
  expect(await lastError()).toBe(why);

  // Without the repetition the same two locations are all there is, and the third has ended.
  answers["locations"] = [first, third];
  expect((await poll(START + 2 * DAY)).error).toBeUndefined();
  expect(await count("feature")).toBe(2);
  // Most of the states left with it, which the status says until later lists agree.
  expect(await lastError()).toMatch(
    /^the answer states 4 of 9 readings in effect, and the other 5 are not ended: 1 answer.* held back since/,
  );
}, 60_000);

it("confirms a register of other locations though live states are published in between", async () => {
  const { answers, fetch } = liveOnly(() =>
    Response.json({ items: listed, total_count: listed.length }),
  );
  await approveFeed(db.sql, feed);
  const { tick } = await worker("one", fetch);
  expect((await tick(0)).error).toBeUndefined();
  const renumbered = (answers["locations"] as Item[]).map((location) => ({
    ...location,
    id: location.id + 1_000_000,
  }));
  answers["locations"] = renumbered;
  const day = (minute: number) => tick(24 * 60 + minute);
  // The states go on by the register that is believed, also in the third poll, which leaves
  // the other one alone.
  for (const [minute, answers] of [
    [0, 1],
    [5, 2],
    [10, 2],
  ] as const) {
    expect(await day(minute)).toMatchObject({ outcome: "changed" });
    expect(await lastError()).toMatch(new RegExp(`turnover of ids, ${answers} answer`));
    expect(await count("feature")).toBe(3);
  }
  expect((await day(15)).error).toBeUndefined();
  expect(await lastError()).toBeNull();
  const ids = await db.sql<{ id: string }[]>`
    SELECT source_record_id AS id FROM conditions.feature
     WHERE source_id = ${feed.id} AND tombstoned_at IS NULL ORDER BY id`;
  expect(ids.map(({ id }) => id)).toEqual(renumbered.map(({ id }) => String(id)).sort());
}, 60_000);

it("recovers a station change inside the gap left by a partial hourly list", async () => {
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
  const { payloads, lastFetchedAt } = roles;
  // The list lacks the station. The changes of the same poll have it, and are asked for
  // from the same boundary until a list or all changes since the last one were accepted.
  expect((await run(60)).error).toBeUndefined();
  expect(await lastError()).toMatch(/^status: 1 of its 2 records came twice/);
  expect(await latest()).toBe("out_of_order");
  expect((await run(61)).outcome).toBe("failed");
  expect((await run(62)).outcome).toBe("failed");
  // A whole list beside doubtful changes may lack what changed while it was read.
  expect((await run(63)).error).toMatch(/received 1 of the 2 records/);
  expect((await lastAttempt(db.sql, feed.id)).outcome).toBe("failed");
  expect(roles.payloads).toBe(payloads);
  expect(roles.lastFetchedAt).toBe(lastFetchedAt);
  expect((await run(65)).error).toBeUndefined();
  expect(bounds.at(-1)).toBe("2026-10-06T03:04:00Z");
  expect(await latest()).toBe("out_of_order");
  expect(roles.lastFetchedAt.status).toBe(at(65));
  expect(roles.lastFetchedAt.changes).toBe(at(65));
  expect(roles.payloads.changes).toHaveLength(1);
}, 60_000);

it("retries a counted but withheld hourly list from the accepted delta boundary", async () => {
  const missed = {
    uid: "259994189",
    status: "CHARGING",
    status_last_updated: new Date(at(30)).toISOString(),
  };
  let minute = 0;
  const bounds: string[] = [];
  const { poll, roles, fetchState } = liveOnly((since) => {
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

// Moving the worker's request clock does not age PostgreSQL's acceptance clock.
const age = (minutes: number) => ageSource(db.sql, feed.id, minutes);

async function evidence() {
  const [row] = await db.sql<
    {
      attempt: string;
      success: Date;
      deadline: Date;
      polled: Date;
      readings: Date;
      records: Date;
      offers: Date;
    }[]
  >`
    SELECT (SELECT max(accepted_attempt) FROM conditions.source_endpoint
             WHERE source_id = source AND confirms) AS attempt,
           last_success_at AS success, freshness_deadline AS deadline,
           polled_at AS polled, readings_until AS readings, records_until AS records, offers_until AS offers
      FROM conditions.source_evidence JOIN conditions.source_status USING (source)
     WHERE source = ${feed.id}`;
  return row!;
}

/** Evidence carried in the current page sent to a peer. */
async function publishedEvidence() {
  const publisher: PublisherContext = {
    sql: db.sql,
    key: SecretsKey.parse(TEST_SECRETS_KEY),
    origin: "publisher.example.org",
    now: () => new Date().toISOString(),
    offerTo: () => ({}),
  };
  const peer = "peer.example.org";
  const [answer] = (
    await requestGrants(publisher, peer, [
      {
        source: feed.id,
        coverage: { observation: "current" },
        properties: ["charging.evse_status"],
      },
    ])
  ).results;
  if (!answer || !("granted" in answer)) throw new Error(JSON.stringify(answer));
  const { grant, generation, epoch } = answer.granted;
  const page = await readCurrentPage(publisher, peer, {
    type: "CurrentRequest",
    protocol: PROTOCOL_VERSION,
    origin: peer,
    audience: publisher.origin,
    grant,
    generation,
    epoch,
    walk: randomUUID(),
    page: 1,
  });
  if (!page.ok) throw new Error(JSON.stringify(page.refusal));
  return page.value.page.evidence;
}

it.each(["withheld list", "failed second page"])(
  "replays scheduled changes after a %s while the hourly list waits to be asked again",
  async (failure) => {
    await approveFeed(db.sql, feed);
    const api = Fastify();
    onTestFinished(() => api.close());
    registerApiRoutes(api, db.sql, { registry });
    const current = async () => {
      const response = await api.inject(`/observations/latest?source=${feed.id}`);
      expect(response.statusCode, response.body).toBe(200);
      return response.json().records;
    };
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
    // The poll that fails, and the one after it that asks for both again and fails too.
    const failing = () => minute === 60 || minute === 65;
    let secondPage = false;
    const { fetch } = liveOnly((since, url) => {
      if (!since) {
        hourly.push(minute);
        const items = !failing() || lostPage ? listed : listed.slice(0, 2);
        return Response.json({ items, total_count: items.length });
      }
      if (url.searchParams.has("page")) {
        secondPage = true;
        return new Response(null, { status: 503 });
      }
      changes.push(since);
      if (failing() && lostPage) {
        return Response.json({
          items: [listed[0]],
          total_count: 2,
          next_path: `${url.pathname}${url.search}&page=1`,
        });
      }
      const items =
        minute === 35
          ? [{ ...listed[0], status: "OUTOFORDER", status_last_updated: when(35) }]
          : minute === 70 && Date.parse(since) <= Date.parse(missed.status_last_updated)
            ? [missed]
            : [];
      return Response.json({ items, total_count: items.length });
    });
    const live = async () => db.sql`
      SELECT value_text FROM conditions.observation_latest
       WHERE source_id = ${feed.id} AND NOT (reading ? 'validUntil')`;
    const starts = async () => db.sql`
      SELECT requested_at, answer_attempt FROM conditions.source_endpoint
       WHERE source_id = ${feed.id} AND role IN ('status', 'changes') ORDER BY role`;

    const first = await worker("first", fetch);
    let base: Date | undefined;
    const checkLive = async () => {
      const { polled, readings, offers, records } = await evidence();
      expect(readings.getTime()).toBe(polled.getTime() + 30 * 60_000);
      base ??= polled;
      // Two days, two ticks and the ten minutes a poll may take longer.
      expect(records.getTime()).toBe(base.getTime() + 2 * DAY + (20 - minute) * 60_000);
      expect(offers).toEqual(records);
      const rows = await current();
      expect(rows).toHaveLength(6);
      const reading = (componentKey: string, value: string) =>
        expect.objectContaining({
          subject: expect.objectContaining({ componentKey }),
          result: expect.objectContaining({ value }),
          validUntil: readings.toISOString(),
        });
      expect(rows).toContainEqual(reading("259994190", "available"));
      expect(rows).toContainEqual(
        reading("262347503", lostPage && minute >= 35 ? "out_of_order" : "available"),
      );
      if (minute === 70) expect(rows).toContainEqual(reading(missed.uid, "charging"));
      if (minute === 35 || minute === 70)
        expect(await publishedEvidence()).toMatchObject({
          readingsUntil: readings.toISOString(),
          offersUntil: offers.toISOString(),
          recordsUntil: records.toISOString(),
        });
    };
    for (minute = 0; minute <= last; minute += 5) {
      if (minute > 0) await age(5);
      expect((await first.tick(minute)).outcome).toBe("changed");
      await checkLive();
    }
    const before = await starts();
    expect(before).toHaveLength(2);
    expect(before.every((row) => row.answer_attempt !== null)).toBe(true);
    // Neither answer of a failed poll was accepted, so both are asked for again with the
    // next changes. After its second failure the list waits twice as long as they do.
    for (minute of [60, 65]) {
      await age(minute - (minute === 60 ? last : 60));
      const held = await evidence();
      if (!lostPage) expect(await current()).toEqual([]);
      secondPage = false;
      const rejected = await first.tick(minute);
      if (lostPage) {
        expect(secondPage).toBe(true);
        expect(rejected.error).toContain("503");
      } else {
        expect(rejected).toMatchObject({ outcome: "partial", withheld: 4 });
        expect((await lastAttempt(db.sql, feed.id)).outcome).toBe("partial");
        const [status] = await db.sql`
          SELECT last_outcome, last_network_success_at FROM conditions.source_status
           WHERE source = ${feed.id}`;
        expect(status).toMatchObject({
          last_outcome: "partial",
          last_network_success_at: new Date(at(minute)),
        });
        expect(await current()).toEqual([]);
      }
      expect(await evidence()).toEqual(held);
      expect(await publishedEvidence()).toMatchObject({
        readingsUntil: held.readings.toISOString(),
      });
      expect(await starts()).toEqual(
        before.map((row) => ({ ...row, requested_at: new Date(at(minute)) })),
      );
      expect(await live()).toHaveLength(6);
      expect((await first.tick(minute + 1)).notDue).toBe(true);
    }
    minute = 70;
    await age(5);
    let owner = first;
    if (lostPage) {
      const held = await evidence();
      const parked = await first.park();
      // Another worker takes over in between and gets no answer that could be accepted.
      const asked: string[] = [];
      const cold = await worker("cold", async (input) => {
        asked.push(new URL(String(input)).pathname.split("/").pop()!);
        return new Response(null, { status: 503 });
      });
      await cold.tick(66);
      expect(asked).toContain("locations");
      expect(asked).not.toContain("evses");
      expect(await evidence()).toEqual(held);
      await cold.park();
      owner = await worker("first", fetch, parked);
    }
    expect((await owner.tick(minute)).outcome).toBe("changed");
    await checkLive();
    expect(hourly).toEqual([0, 60, 65]);
    expect(changes.slice(-3)).toEqual(Array(3).fill(when(last - 1).replace(".000Z", "Z")));
    expect(await live()).toContainEqual({ value_text: "charging" });
    const parked = await owner.park();
    expect(parked.roles.lastFetchedAt).toMatchObject({ status: at(0), changes: at(70) });
    expect(parked.roles.statusIndex).toBeDefined();

    // A successor that actually publishes a new base invalidates the parked
    // one. Returning to the original owner cannot rejoin it to later deltas.
    const next = await worker("second", fetch);
    minute = 1440;
    expect((await next.tick(minute)).outcome).toBe("changed");
    await next.park();
    const back = await worker("first", fetch, parked);
    const requests = changes.length;
    const replacement = await evidence();
    minute += 5;
    await back.tick(minute);
    expect(await evidence()).toEqual(replacement);
    expect(changes).toHaveLength(requests);
    expect(hourly).toEqual([0, 60, 65, 1440]);
  },
  90_000,
);

it("takes an hourly list with a state nobody can read, and ends only that reading", async () => {
  await approveFeed(db.sql, feed);
  const bounds: string[] = [];
  let minute = 0;
  const { fetch } = liveOnly((since) => {
    if (since) bounds.push(since);
    const items = since
      ? []
      : minute === 60
        ? [...listed.slice(0, 5), { uid: listed[5]!.uid }]
        : listed;
    return Response.json({ items, total_count: items.length });
  });
  const live = async () =>
    (
      await db.sql`SELECT 1 FROM conditions.observation_latest
        WHERE source_id = ${feed.id} AND NOT (reading ? 'validUntil')`
    ).length;
  const owner = await worker("first", fetch);
  await owner.tick(0);
  expect(await live()).toBe(6);
  await age(60);
  minute = 60;
  expect(await owner.tick(60)).toMatchObject({ outcome: "changed", rejected: 1 });
  const { polled, readings } = await evidence();
  expect(readings.getTime()).toBe(polled.getTime() + 30 * 60_000);
  expect(await live()).toBe(5);
  // The list is the new base: the next changes are asked from there.
  minute = 65;
  expect(await owner.tick(65)).toMatchObject({ outcome: "changed", rejected: 0 });
  expect(bounds.at(-1)).toBe(when(59).replace(".000Z", "Z"));
}, 60_000);

it("asks again from the last changes it could read, until nobody has to guess whose one was", async () => {
  await approveFeed(db.sql, feed);
  const bounds: string[] = [];
  let minute = 0;
  const change = { uid: listed[0]!.uid, status: "CHARGING", status_last_updated: when(8) };
  const { fetch } = liveOnly((since) => {
    if (since) bounds.push(since);
    // At 10 the publisher leaves out what changed about it.
    const items = !since
      ? listed
      : minute === 5
        ? []
        : minute === 10
          ? [{ uid: change.uid }]
          : [change];
    return Response.json({ items, total_count: items.length });
  });
  const owner = await worker("first", fetch);
  await owner.tick(0);
  minute = 5;
  expect((await owner.tick(5)).outcome).toBe("changed");
  const held = await evidence();
  minute = 10;
  expect(await owner.tick(10)).toMatchObject({ outcome: "partial", rejected: 1 });
  expect(await evidence()).toEqual(held);
  minute = 15;
  expect(await owner.tick(15)).toMatchObject({ outcome: "changed", rejected: 0 });
  expect(bounds.slice(-2)).toEqual(Array(2).fill(when(4).replace(".000Z", "Z")));
  const [row] = await db.sql<{ value: string }[]>`
    SELECT value_text AS value FROM conditions.observation_latest
     WHERE source_id = ${feed.id} AND template #>> '{subject,componentKey}' = ${change.uid}`;
  expect(row?.value).toBe("charging");
}, 60_000);

it("publishes the catalogue while a worker that took over still waits for the live list", async () => {
  await approveFeed(db.sql, feed);
  let minute = 0;
  let cut = false;
  const hourly: number[] = [];
  const { fetch } = liveOnly((since) => {
    if (!since) hourly.push(minute);
    const items = since ? [] : cut ? listed.slice(0, 2) : listed;
    return Response.json({ items, total_count: items.length });
  });
  const live = async () =>
    (
      await db.sql`
        SELECT 1 FROM conditions.observation_latest
         WHERE source_id = ${feed.id} AND NOT (reading ? 'validUntil')`
    ).length;
  const first = await worker("first", fetch);
  expect((await first.tick(0)).outcome).toBe("changed");
  cut = true;
  for (minute of [60, 65]) {
    await age(minute === 60 ? 60 : 5);
    expect(await first.tick(minute)).toMatchObject({ outcome: "partial", withheld: 4 });
  }
  await first.park();

  // The list failed twice and waits until minute 75. The catalogue is a lost answer, an hour old.
  const cold = await worker("cold", fetch);
  minute = 70;
  await age(5);
  const before = await evidence();
  expect((await cold.tick(minute)).error).toBeUndefined();
  expect(hourly).toEqual([0, 60, 65]);
  const after = await evidence();
  expect(after.records.getTime()).toBeGreaterThan(before.records.getTime() + 3_600_000);
  // Nobody stated the live states since, so they neither end nor count as confirmed.
  expect(after.readings).toEqual(before.readings);
  expect([await live(), await count("feature"), await count("offer")]).toEqual([6, 3, 3]);
  expect(await lastError()).toContain(
    `status: no retained answer available until the next permitted poll, from ${when(75)}`,
  );

  cut = false;
  minute = 75;
  expect((await cold.tick(minute)).outcome).toBe("changed");
  expect(hourly).toEqual([0, 60, 65, 75]);
  expect((await evidence()).readings.getTime()).toBeGreaterThan(before.readings.getTime());
  expect(await live()).toBe(6);
}, 60_000);

it("waits for an accepted answer of every endpoint before local handback and archive recovery", async () => {
  const { sql } = db;
  await approveFeed(sql, feed);
  let shrink = false;
  const { fetch } = liveOnly((since) => {
    const items = since ? [] : shrink ? listed.slice(0, 2) : listed;
    return Response.json({ items, total_count: items.length });
  });
  const owner = await worker("restored", fetch);
  expect((await owner.tick(0)).outcome).toBe("changed");
  const before = await evidence();
  await sql`INSERT INTO conditions.instance_recovery
    (origin, exported_at, exported_revision, restored_at, resumed_at)
    VALUES ('database', now() - interval '1 day', 1, now(), now())`;
  await sql`INSERT INTO conditions.source_authority
    (source_id, logical_id, origin, generation, shown_origin, shown_generation, chosen_at, chosen_by)
    VALUES (${feed.id}, ${feed.id}, NULL, 2, 'peer', 1, now(), 'test')`;
  const shown = async () =>
    (
      await sql<{ peer: boolean }[]>`
    SELECT conditions.source_is_received(${feed.id}) AS peer`
    )[0]!.peer;
  expect(await archiveReadiness(sql)).toBe("waiting");
  expect(await shown()).toBe(true);

  // Every role answered since the restore, but four series are still in doubt.
  shrink = true;
  expect(await owner.tick(1440)).toMatchObject({ outcome: "partial", withheld: 4 });
  const beside = await evidence();
  expect(beside.readings).toEqual(before.readings);
  expect(beside.records.getTime()).toBeGreaterThan(before.records.getTime());
  expect(beside.offers.getTime()).toBeGreaterThan(before.offers.getTime());
  expect(await archiveReadiness(sql)).toBe("waiting");
  expect(await shown()).toBe(true);
  expect(await owner.tick(1445)).toMatchObject({ outcome: "partial", withheld: 4 });
  expect(await archiveReadiness(sql)).toBe("waiting");
  expect(await shown()).toBe(true);

  // The list waits longer now. All changes since the one before it say what that would.
  expect((await owner.tick(1450)).outcome).toBe("changed");
  expect(await archiveReadiness(sql)).toBe("ready");
  expect(await shown()).toBe(false);
}, 60_000);

it.each([
  { since: "changes", minute: 35, held: true },
  { since: "an hourly list", minute: 60, held: false },
])(
  "serves a restored backup again with a whole state only, when the process accepted $since after it",
  async ({ minute: accepted, held }) => {
    await approveFeed(db.sql, feed);
    const moved = { uid: "259994189", status: "CHARGING", status_last_updated: when(30) };
    let minute = 0;
    let shrink = false;
    const { fetch } = liveOnly((since) => {
      const all = minute < 30 ? listed : [...listed.filter(({ uid }) => uid !== moved.uid), moved];
      const changes = minute >= 30 && Date.parse(since ?? "") <= at(30) ? [moved] : [];
      const items = since ? changes : shrink ? all.slice(0, 1) : all;
      return Response.json({ items, total_count: items.length });
    });
    const first = await worker("first", fetch);
    expect((await first.tick(0)).outcome).toBe("changed");
    const answers = await first.park();

    const living = db;
    onTestFinished(() => living.close());
    const backup = await createTestDatabase({ copyOf: living });
    const second = await worker("second", fetch, answers);
    await age(accepted);
    minute = accepted;
    expect((await second.tick(minute)).outcome).toBe("changed");
    expect(await states()).toContain("charging");
    const later = await second.park();

    db = backup;
    const { sql } = db;
    expect(await states()).not.toContain("charging");
    await sql`INSERT INTO conditions.instance_recovery
      (origin, exported_at, exported_revision, restored_at, resumed_at)
      VALUES ('database', now() - interval '1 day', 1, now(), now())`;
    await sql`INSERT INTO conditions.source_authority
      (source_id, logical_id, origin, generation, shown_origin, shown_generation, chosen_at, chosen_by)
      VALUES (${feed.id}, ${feed.id}, NULL, 2, 'peer', 1, now(), 'test')`;
    const returned = async () => {
      const [row] = await sql<{ peer: boolean }[]>`
        SELECT conditions.source_is_received(${feed.id}) AS peer`;
      return { archive: await archiveReadiness(sql), peer: row!.peer };
    };
    const waiting = { archive: "waiting", peer: true };
    const done = { archive: "ready", peer: false };

    // A day on everything is due, and the publisher's list has one series of six.
    const restored = await worker("restored", fetch, later);
    shrink = true;
    await age(1440);
    for (minute of [1440, 1445]) {
      expect(await restored.tick(minute)).toMatchObject({
        outcome: "partial",
        withheld: held ? 4 : 5,
      });
      expect(await returned()).toEqual(waiting);
    }
    // The list waits longer now, and only the changes are asked for.
    minute = 1450;
    const alone = await restored.tick(minute);
    if (held) {
      expect(alone.outcome).toBe("changed");
    } else {
      expect(await lastError()).toContain("no retained answer available");
      expect(await returned()).toEqual(waiting);
      shrink = false;
      minute = 1470;
      expect((await restored.tick(minute)).outcome).toBe("changed");
    }
    expect(await returned()).toEqual(done);
    expect(await states()).toContain("charging");
  },
  60_000,
);
