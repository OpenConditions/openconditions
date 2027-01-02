import { withPolledValidity } from "@openconditions/core";
import { productionRegistry } from "@openconditions/model-registry";
import { sweepRecords, syncSources, writeSnapshot } from "@openconditions/storage";
import type postgres from "postgres";
import { beforeEach, describe, expect, it } from "vitest";
import { executionDigest, scheduleKey, scheduleOf } from "../acquisition/execution.js";
import { DEFAULT_SETTINGS, withSettings } from "../instance/configuration.js";
import { heardBy } from "../pipeline/heard.js";
import { createRoleState, rolesDue } from "../pipeline/run-types.js";
import { recordAttempt } from "../pipeline/source-status.js";
import { asPoll, openAttempt, recordPoll } from "./helpers/authority.js";
import { repoFeed } from "./helpers/catalog.js";
import { sameEnds } from "./helpers/endpoint-account.js";
import { useTestSql } from "./helpers/integration-sql.js";
import { situationDraft } from "./helpers/situations.js";

let sql: postgres.Sql;
useTestSql(
  (client) => {
    sql = client;
  },
  { max: 3 },
);

const registry = productionRegistry();
const SOURCE = "nl-ndw-charging";
beforeEach(async () => {
  await sql`TRUNCATE conditions.source_poll_attempt, conditions.source_status, conditions.source_endpoint, conditions.source,
    conditions.source_approval, conditions.situation, conditions.federation_outbox CASCADE`;
});

const timing = (cadenceSec: number, freshnessWindowSec = 900, slowestCadenceSec = cadenceSec) => ({
  cadenceSec,
  slowestCadenceSec,
  freshnessWindowSec,
});
const success = (over: ReturnType<typeof timing>, attemptAt = new Date().toISOString()) =>
  recordPoll(
    sql,
    SOURCE,
    { attemptAt, outcome: "validated_unchanged", freshnessWindowSec: over.freshnessWindowSec },
    over,
  );
const failure = (over: ReturnType<typeof timing>, attemptAt = new Date().toISOString()) =>
  recordPoll(
    sql,
    SOURCE,
    {
      attemptAt,
      outcome: "error",
      error: "down",
      networkValidated: false,
      freshnessWindowSec: over.freshnessWindowSec,
    },
    over,
  );

/** The last acceptance of the source, and for how many seconds its records stand and count as fresh. */
async function accepted() {
  const [row] = await sql<
    {
      attempt: string;
      finished: Date;
      cadence: number;
      stands: number;
      fresh: number;
      since: Date | null;
    }[]
  >`SELECT e.accepted_attempt AS attempt, e.accepted_at AS finished, e.cadence_sec AS cadence,
           extract(epoch FROM e.records_until - e.accepted_at)::int AS stands,
           extract(epoch FROM e.fresh_until - e.accepted_at)::int AS fresh, s.fresh_since AS since
      FROM conditions.source_endpoint e JOIN conditions.source_status s ON s.source = e.source_id
     WHERE e.source_id = ${SOURCE}`;
  return row!;
}
/** Moves the last success into the past, as time passing does. */
const age = async (seconds: number) => {
  await sql`
    UPDATE conditions.source_endpoint SET accepted_at = accepted_at - t.past,
           readings_until = readings_until - t.past, offers_until = offers_until - t.past,
           records_until = records_until - t.past, fresh_until = fresh_until - t.past
      FROM (SELECT accepted_finished_at - clock_timestamp() + make_interval(secs => ${seconds}) AS past
              FROM conditions.source_status WHERE source = ${SOURCE}) t
     WHERE source_id = ${SOURCE}`;
  await sql`
  UPDATE conditions.source_status SET accepted_finished_at = clock_timestamp() - make_interval(secs => ${seconds}),
         last_success_at = clock_timestamp() - make_interval(secs => ${seconds}),
         last_network_success_at = clock_timestamp() - make_interval(secs => ${seconds})
   WHERE source = ${SOURCE}`;
};

/** For how long after the last success a reading of the source is current. */
async function currentFor(): Promise<number> {
  const reading = {
    property: "charging.evse_status",
    provenance: { origin: "feed", accessMode: "bulk", sourceId: SOURCE },
  };
  const runner = {
    execute: async (query: string, params?: unknown[]) =>
      (await sql.unsafe(query, params as never)) as never,
  };
  const [read] = await withPolledValidity(runner as never, registry, [reading]);
  const until = Date.parse((read as { validUntil?: string }).validUntil!);
  return Math.round((until - (await accepted()).finished.getTime()) / 1000);
}

/** The catalogue says how often the source is polled now. */
const catalogued = (cadenceSec: number) => {
  const feed = repoFeed(SOURCE);
  return syncSources(sql, [{ ...feed, cadenceSec }]);
};

describe("what a source's last accepted success promised", () => {
  it.each([
    [600, 900, 1800],
    [600, 1800, 3600],
    [1800, 600, 1800],
  ])(
    "polled every %i s and then every %i s, holds by the first until the second was accepted",
    async (from, to, then) => {
      await catalogued(from);
      await success(timing(from));
      const before = await currentFor();
      expect(before).toBe(Math.max(1800, 2 * from));
      // The definition changes; nothing was polled at the new interval yet.
      await catalogued(to);
      expect(await currentFor()).toBe(before);
      await failure(timing(to));
      expect(await currentFor()).toBe(before);
      await success(timing(to));
      expect(await currentFor()).toBe(then);
    },
  );

  it("stands for a source the catalogue no longer names", async () => {
    await catalogued(1800);
    await success(timing(1800));
    await sql`DELETE FROM conditions.source WHERE id = ${SOURCE}`;
    expect(await currentFor()).toBe(3600);
  });

  it("is not stretched by a failed attempt with a longer window", async () => {
    await success(timing(600, 1800));
    const before = await accepted();
    await failure(timing(600, 3600));
    expect(await accepted()).toEqual(before);
    const [status] = await sql`
      SELECT last_outcome, freshness_deadline - last_success_at = interval '1800 seconds' AS kept
        FROM conditions.source_status WHERE source = ${SOURCE}`;
    expect(status).toEqual({ last_outcome: "failed", kept: true });
  });

  it("reports the start of the accepted poll even after a later partial answer", async () => {
    const start = new Date(Date.now() - 4000);
    const id = await success(timing(120), start.toISOString());
    const { finished } = await accepted();
    expect(finished.getTime()).toBeGreaterThan(start.getTime());
    await recordPoll(
      sql,
      SOURCE,
      {
        outcome: "partial",
        networkValidated: true,
        freshnessWindowSec: 900,
      },
      timing(120),
    );
    const evidence = () => sql`
      SELECT poll_started_at, polled_at FROM conditions.source_evidence WHERE source = ${SOURCE}`;
    expect(await evidence()).toEqual([{ poll_started_at: start, polled_at: finished }]);
    // Retention may remove the scheduling hint. It cannot change the confirmation.
    await sql`DELETE FROM conditions.source_poll_attempt WHERE id = ${id}`;
    expect(await evidence()).toEqual([{ poll_started_at: null, polled_at: finished }]);
  });

  it("is the later of two that began at the same instant, whole, and never an older one's", async () => {
    const at = new Date().toISOString();
    const earlier = new Date(Date.parse(at) - 60_000).toISOString();
    const first = await openAttempt(sql, SOURCE, earlier, timing(60, 60));
    await success(timing(600, 900), at);
    const second = await success(timing(1800, 3600), at);
    expect(await accepted()).toMatchObject({
      attempt: String(second),
      cadence: 1800,
      stands: 3600,
      fresh: 3600,
    });
    // One that began before it and ends after it moves nothing.
    const whole = await accepted();
    await asPoll(sql, first, earlier, (attempt) =>
      recordAttempt(attempt, {
        attemptAt: earlier,
        outcome: "validated_unchanged",
        freshnessWindowSec: 60,
      }),
    );
    expect(await accepted()).toEqual(whole);
    await sameEnds(sql);
  });

  it("is what its attempt was admitted with, however the feed reads when it ends", async () => {
    const attemptAt = new Date().toISOString();
    const permit = await openAttempt(sql, SOURCE, attemptAt, timing(600, 900));
    await asPoll(sql, permit, attemptAt, (attempt) =>
      recordAttempt(attempt, {
        outcome: "validated_unchanged",
        attemptAt,
        freshnessWindowSec: 7200,
      }),
    );
    expect(await accepted()).toMatchObject({ cadence: 600, fresh: 900 });
  });

  it("does not come from an answer that renews nothing", async () => {
    await success(timing(600));
    const before = await accepted();
    await recordPoll(
      sql,
      SOURCE,
      {
        outcome: "partial",
        networkValidated: true,
        publicationFresh: false,
        freshnessWindowSec: 3600,
      },
      timing(1800, 3600),
    );
    expect(await accepted()).toEqual(before);
  });

  it("marks a return only after the window of the success before it ran out", async () => {
    await success(timing(600, 900));
    expect((await accepted()).since).toBeNull();
    await age(890);
    await success(timing(600, 900));
    expect((await accepted()).since).toBeNull();
    await age(910);
    // The next one's longer window says nothing about the gap before it.
    await success(timing(600, 7200));
    const back = await accepted();
    expect(back.since).toEqual(back.finished);
    await success(timing(600, 7200));
    expect((await accepted()).since).toEqual(back.since);
  });
});

describe("a feed of several intervals", () => {
  const irve = (main: number) =>
    withSettings(repoFeed("fr-irve-charging"), { ...DEFAULT_SETTINGS, cadence: { main } });

  const evidence = async (id: string) => {
    const [row] = await sql<{ polled: Date; readings: Date; offers: Date; records: Date }[]>`
      SELECT polled_at AS polled, readings_until AS readings, offers_until AS offers,
             records_until AS records FROM conditions.source_evidence WHERE source = ${id}`;
    return row!;
  };

  it.each([
    [86400, 172800],
    [172800, 86400],
  ])("keeps the original base and tariff deadlines through a %i to %i edit", async (from, to) => {
    const feed = irve(from);
    const next = irve(to);
    expect(executionDigest(next)).toBe(executionDigest(feed));
    const roles = createRoleState();
    const start = Date.now();
    const poll = async (minute: number, current: typeof feed, failed = false) => {
      const now = start + minute * 60_000;
      const at = new Date(now).toISOString();
      const due = rolesDue(current, roles, now);
      if (!failed) {
        for (const role of due) roles.lastFetchedAt[role] = now;
      }
      await recordPoll(
        sql,
        current,
        {
          outcome: failed ? "failed" : "validated_unchanged",
          freshnessWindowSec: current.freshnessWindowSec,
          attemptAt: at,
          heard: heardBy(current, roles, due, { reads: false, states: "heard" }),
        },
        scheduleOf(current),
      );
      return due;
    };
    expect(await poll(0, feed)).toEqual(["main", "status", "tariffs"]);
    const whole = await evidence(feed.id);
    expect(whole.records.getTime() - whole.polled.getTime()).toBe(2 * from * 1000);
    expect(whole.offers).toEqual(whole.records);
    expect(await poll(10, next)).toEqual(["status"]);
    const live = await evidence(feed.id);
    expect(live.readings.getTime()).toBeGreaterThan(whole.readings.getTime());
    expect(live).toMatchObject({ offers: whole.offers, records: whole.records });
    await poll(20, next, true);
    expect(await evidence(feed.id)).toEqual(live);

    // After a restart a status can answer with no role clocks for the base.
    roles.lastFetchedAt = { status: start + 30 * 60_000 };
    const at = new Date(start + 30 * 60_000).toISOString();
    await recordPoll(
      sql,
      next,
      {
        outcome: "validated_unchanged",
        attemptAt: at,
        freshnessWindowSec: next.freshnessWindowSec,
        heard: heardBy(next, roles, ["status"], { reads: false, states: "heard" }),
      },
      scheduleOf(next),
    );
    expect(await evidence(feed.id)).toMatchObject({ offers: whole.offers, records: whole.records });

    await poll(3 * 1440, next);
    const renewed = await evidence(feed.id);
    expect(renewed.records.getTime() - renewed.polled.getTime()).toBe(2 * to * 1000);
    expect(renewed.offers).toEqual(renewed.records);
  });

  it("does not grant a first deadline for a part that never answered", async () => {
    const feed = irve(86400);
    await recordPoll(
      sql,
      feed,
      {
        outcome: "validated_unchanged",
        freshnessWindowSec: feed.freshnessWindowSec,
        heard: { parts: { offers: null, records: null } },
      },
      scheduleOf(feed),
    );
    const first = await evidence(feed.id);
    expect(first.readings > first.polled).toBe(true);
    expect(first.offers <= first.polled).toBe(true);
    expect(first.records <= first.polled).toBe(true);
  });

  it("holds the original reading window when only another part answers", async () => {
    await success(timing(1800));
    const whole = await evidence(SOURCE);
    await recordPoll(
      sql,
      SOURCE,
      {
        outcome: "validated_unchanged",
        freshnessWindowSec: 900,
        heard: { parts: { readings: null } },
      },
      timing(600),
    );
    expect((await evidence(SOURCE)).readings).toEqual(whole.readings);
  });

  it("states its shortest and its slowest, and what changes them", () => {
    const feed = repoFeed("fr-irve-charging");
    const { cadenceSec, slowestCadenceSec } = scheduleOf(feed);
    expect(cadenceSec).toBe(feed.cadenceSec);
    expect(slowestCadenceSec).toBe(feed.endpoints["main"]!.cadenceSec);
    const faster = {
      ...feed,
      endpoints: { ...feed.endpoints, main: { ...feed.endpoints["main"]!, cadenceSec: 3600 } },
    };
    expect(scheduleKey(faster)).not.toBe(scheduleKey(feed));
  });

  it("keeps its records by the base interval it was accepted at, until a faster one is", async () => {
    await catalogued(60);
    const day = 86_400;
    const write = { registry, instanceId: "test.local", now: new Date().toISOString() };
    await writeSnapshot(
      sql,
      SOURCE,
      { situations: [situationDraft("base", {}, SOURCE)] },
      { ...write, complete: true },
    );
    const sweep = async () =>
      (
        await sweepRecords(sql, {
          registry,
          instanceId: "test.local",
          now: new Date().toISOString(),
          historyDays: 90,
        })
      ).orphaned;
    await success(timing(60, 900, day));
    await age(1.5 * day);
    // The base is fetched every hour from now on, says the catalogue; no such poll succeeded yet.
    await failure(timing(60, 900, 3600));
    expect(await sweep()).toBe(0);
    await success(timing(60, 900, 3600));
    await age(1.5 * day);
    expect(await sweep()).toBe(1);
  });
});
