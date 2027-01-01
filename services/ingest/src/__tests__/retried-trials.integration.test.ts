import { readFileSync } from "node:fs";
import { productionRegistry } from "@openconditions/model-registry";
import {
  ensureObservationPartitions,
  retentionClasses,
  syncSources,
} from "@openconditions/storage";
import { createTestDatabase, type TestDatabase } from "@openconditions/test-database";
import Fastify from "fastify";
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { readBy, readingDigest } from "../acquisition/execution.js";
import { type PermittedFeed, permitAcquisition } from "../acquisition/permit.js";
import { registerApiRoutes } from "../api/routes.js";
import { pollSpace } from "../capacity/poll.js";
import { qualifications, trialDelaySec } from "../capacity/trials.js";
import { DEFAULT_SETTINGS, withSettings } from "../instance/configuration.js";
import type { RunResult } from "../pipeline/run.js";
import { admitWork, approveFeed, testAuthority } from "./helpers/authority.js";
import { repoFeed } from "./helpers/catalog.js";
import { age, scheduledWorker, standing, sweepNow } from "./helpers/scheduled-worker.js";
import { testStorage } from "./helpers/storage.js";

/**
 * A high-volume feed is measured by one bounded poll. Whatever keeps that from
 * happening, a busy publisher, a crash or a week switched off, it comes again by
 * itself. Only a finished measurement that does not fit the operator's limits waits for them.
 */
const feed = repoFeed("fr-irve-charging");
const registry = productionRegistry();
const DAY = 1440;
const START = Date.now() - 12 * 86_400_000;

let db: TestDatabase;
beforeEach(async () => {
  db = await createTestDatabase();
  const { sql } = db;
  for (const now of [START, Date.now()])
    await ensureObservationPartitions(sql, {
      now: new Date(now),
      classes: retentionClasses(registry),
    });
  await limits({});
  await syncSources(sql, [feed]);
  await approveFeed(sql, feed);
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
}, 120_000);
afterEach(async () => {
  vi.restoreAllMocks();
  await db?.close();
}, 30_000);

const limits = (more: object) => db.sql`
  INSERT INTO conditions.instance_state (revision, capacity)
  VALUES (1, ${db.sql.json({ databaseBytes: 100_000_000_000, ...more })})
  ON CONFLICT (id) DO UPDATE SET capacity = excluded.capacity`;
const trial = async () => (await qualifications(db.sql, [feed.id])).get(feed.id);

const fixture = (part: string) =>
  readFileSync(
    new URL(
      `../../../../packages/charging/src/__tests__/fixtures/irve-${part}.csv`,
      import.meta.url,
    ),
    "utf8",
  );

/** A scheduled worker whose publisher can be away, and time that passes for the database too. */
async function worker(src: PermittedFeed = feed) {
  const says = { away: undefined as string | undefined, version: 1 };
  const polls = await scheduledWorker(db.sql, src, {
    start: START,
    storage: await testStorage(db.sql),
    answer(role, { etag, now }) {
      if (says.away === role) return new Response("busy", { status: 503 });
      const current = `"${role}-${says.version}"`;
      if (etag === current) return new Response(null, { status: 304 });
      const observed = new Date(now - 60_000).toISOString();
      const body =
        role === "status"
          ? fixture("dynamic").replace(/2026-10-0[^,]+/g, observed)
          : fixture(role === "main" ? "static" : "tariffs");
      return new Response(body, { headers: { etag: current } });
    },
  });
  let last = 0;
  /** One tick `minute` minutes after the start, and what it asked for. */
  const at = async (minute: number): Promise<RunResult & { asked: string[] }> => {
    await age(db.sql, src.id, minute - last);
    await db.sql`UPDATE conditions.storage_qualification SET
      retry_at = retry_at - make_interval(mins => ${minute - last}),
      measured_at = measured_at - make_interval(mins => ${minute - last})`;
    last = minute;
    const result = await polls.tick(minute);
    return { ...result, asked: polls.asked.map((role) => role.replace("?", "")) };
  };
  return { ...polls, says, at };
}
type Worker = Awaited<ReturnType<typeof worker>>;

/** Installs another reader for the feed as it is read by `src`. */
async function update(w: Worker, src: PermittedFeed = feed, reader = "a corrected reader") {
  const updated = permitAcquisition(readBy(src, reader));
  await approveFeed(db.sql, updated);
  w.job.adopt(updated);
}

/** How many sites and states the public reads. */
async function shown() {
  const api = Fastify();
  onTestFinished(() => api.close());
  registerApiRoutes(api, db.sql, { registry });
  const read = async (path: string) =>
    (await api.inject(`/${path}?source=${feed.id}`)).json().records.length as number;
  return { sites: await read("features"), states: await read("observations/latest") };
}

it("waits ten minutes, then ever longer up to a day", () => {
  expect([1, 2, 3, 4, 5, 6, 7, 40].map((n) => trialDelaySec(n) / 60)).toEqual([
    10,
    30,
    90,
    270,
    810,
    DAY,
    DAY,
    DAY,
  ]);
  // Warnings come first: once their publisher is back, nobody waits a day for them.
  expect([1, 2, 3, 4, 40].map((n) => trialDelaySec(n, true) / 60)).toEqual([10, 30, 60, 60, 60]);
});

it.each([
  ["nz-geonet-quakes", 60],
  ["ar-smn-alerts", 60],
  [feed.id, DAY],
])(
  "lets %s wait %i minutes at most, however often its trial failed",
  async (id, minutes) => {
    const { sql } = db;
    const src = repoFeed(id);
    await syncSources(sql, [src]);
    await approveFeed(sql, src);
    const at = new Date().toISOString();
    const admitted = await admitWork(await testAuthority(sql), { feed: src, purpose: "poll", at });
    if (!("permit" in admitted)) throw new Error(admitted.refused.reason);
    await sql`INSERT INTO conditions.storage_qualification
      (source_id, reading, role, generation, failures, retry_at)
    VALUES (${id}, ${readingDigest(src)}, 'primary', 1, 9, now())`;
    await pollSpace(await testStorage(sql), sql, src, admitted.permit);
    const [waits] = await sql`
    SELECT failures, round(extract(epoch FROM retry_at - now()) / 60)::int AS minutes
      FROM conditions.storage_qualification WHERE source_id = ${id}`;
    expect(waits).toEqual({ failures: 10, minutes });
  },
  120_000,
);

it("tries an updated reader again by itself after its publisher was busy", async () => {
  const w = await worker();
  await w.at(0);
  await update(w);
  w.says.away = "status";
  expect((await w.at(10)).error).toMatch(/503/);
  expect(await trial()).toMatchObject({ state: "failed", failures: 1, unfinished: false });
  expect((await w.at(20)).error).toMatch(/503/);
  expect(await trial()).toMatchObject({ failures: 2 });
  // The status is due with every tick, and not asked for before the wait is over.
  const early = await w.at(30);
  expect(early).toMatchObject({ outcome: "held", asked: [] });
  // It still says what ended the last one, and what to do about it.
  expect(early.error).toMatch(/HTTP 503.*begins by itself after .*pause the feed and resume it/);
  expect(await w.at(40)).toMatchObject({ outcome: "held", asked: [] });

  w.says.away = undefined;
  expect(await w.at(50)).toMatchObject({ outcome: "changed", asked: ["status"] });
  expect(await trial()).toMatchObject({ state: "qualified", failures: 0 });
  expect(await shown()).toEqual({ sites: 5, states: 4 });
  // Measured, it is polled at every tick again.
  expect(await w.at(60)).toMatchObject({ outcome: "validated_unchanged", asked: ["status"] });
}, 120_000);

it("keeps the daily files coming while the trial waits for live status", async () => {
  const w = await worker();
  await w.at(0);
  await update(w);
  w.says.away = "status";
  await w.at(10);
  for (const day of [1, 2, 3, 4]) {
    w.says.version++;
    const polled = await w.at(day * DAY);
    expect(polled.asked).toEqual(expect.arrayContaining(["main", "tariffs"]));
    expect(await sweepNow(db.sql)).toMatchObject({ orphaned: 0 });
    expect(await shown()).toEqual({ sites: 5, states: 0 });
    expect((await standing(db.sql, feed.id)).records).toBeGreaterThan(DAY);
  }
  const { failures } = (await trial())!;
  // Only polls that asked for the status count, and by now they are a day apart.
  const waiting = await w.at(4 * DAY + 10);
  expect(waiting).toMatchObject({ outcome: "held", asked: [] });
  expect((await trial())!.failures).toBe(failures);
  w.says.away = undefined;
  expect((await w.at(5 * DAY)).asked).toContain("status");
  expect(await trial()).toMatchObject({ state: "qualified" });
  expect((await shown()).states).toBe(4);
}, 120_000);

it("hides nothing while an updated reader waits for a status asked for every three days", async () => {
  const slower = permitAcquisition(
    withSettings(feed, { ...DEFAULT_SETTINGS, cadence: { status: 3 * 86_400 } }),
  );
  const w = await worker();
  await w.at(0);
  // Slowed down and updated at once: nothing was accepted under the new interval yet.
  await update(w, slower);
  for (const day of [1, 2]) {
    expect(await w.at(day * DAY)).toMatchObject({ outcome: "changed", asked: ["main", "tariffs"] });
    await sweepNow(db.sql);
    expect((await shown()).sites).toBe(5);
    expect(await trial()).toMatchObject({ state: "required", failures: 0 });
  }
  expect((await w.at(3 * DAY)).asked).toContain("status");
  expect(await trial()).toMatchObject({ state: "qualified" });
}, 120_000);

it("goes on at once after eight days without its publisher or switched off", async () => {
  const w = await worker();
  await w.at(0);
  w.job.stop();
  await age(db.sql, feed.id, 8 * DAY);
  await db.sql`UPDATE conditions.storage_qualification SET measured_at = now() - interval '8 days'`;
  await db.sql`UPDATE conditions.source_poll_attempt SET attempted_at = now() - interval '8 days'`;
  const back = await worker();
  expect(await back.at(8 * DAY)).toMatchObject({
    outcome: "changed",
    asked: ["main", "status", "tariffs"],
  });
  expect(await shown()).toEqual({ sites: 5, states: 4 });
  expect(await trial()).toMatchObject({ state: "qualified" });
}, 120_000);

it("does not repeat a poll that is always rolled back with every tick, nor after a restart", async () => {
  await db.sql.unsafe(`
    CREATE FUNCTION conditions.refuse_write() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'not now'; END $$;
    CREATE TRIGGER refuse_write BEFORE INSERT OR UPDATE ON conditions.feature
      FOR EACH STATEMENT EXECUTE FUNCTION conditions.refuse_write()`);
  const first = await worker();
  for (const [minute, failures] of [
    [0, 1],
    [10, 2],
  ] as const) {
    expect((await first.at(minute)).error).toMatch(/not now/);
    expect(await trial()).toMatchObject({ state: "failed", failures, unfinished: true });
  }
  expect(await first.at(20)).toMatchObject({
    outcome: "held",
    asked: [],
    error: expect.stringMatching(/its last 2 trials ended without a measurement \(.*not now/),
  });
  first.job.stop();

  // What ended it may be any of its files, so a new process asks for none of them either.
  const next = await worker();
  expect((await next.at(DAY)).error).toMatch(/not now/);
  expect(await trial()).toMatchObject({ failures: 3, unfinished: true });
  for (const minute of [10, 30, 80])
    expect(await next.at(DAY + minute)).toMatchObject({ outcome: "held", asked: [] });
  expect(await shown()).toEqual({ sites: 0, states: 0 });
  await db.sql`DROP FUNCTION conditions.refuse_write CASCADE`;
  expect((await next.at(DAY + 90)).error).toBeUndefined();
  expect(await trial()).toMatchObject({ state: "qualified", unfinished: false });
  expect((await shown()).sites).toBe(5);
}, 120_000);

it("counts a trial before its first request, so that one its process died of comes back later", async () => {
  const { sql } = db;
  const admitted = await admitWork(await testAuthority(sql), {
    feed,
    purpose: "poll",
    at: new Date(START).toISOString(),
  });
  if (!("permit" in admitted)) throw new Error(admitted.refused.reason);
  // The process ends here: nothing is settled, released or closed.
  await pollSpace(await testStorage(sql), sql, feed, admitted.permit);
  expect(await trial()).toMatchObject({ state: "running", failures: 1, unfinished: true });
  await sql`UPDATE conditions.ingest_role_lease SET incarnation = incarnation + 1`;
  const next = await worker();
  expect(await next.at(5)).toMatchObject({ outcome: "held", asked: [] });
  expect(await trial()).toMatchObject({ state: "failed", failures: 1 });
  expect(await next.at(10)).toMatchObject({ outcome: "changed" });
  expect(await trial()).toMatchObject({ state: "qualified" });
}, 120_000);

it("begins anew at once when its operator resumes it", async () => {
  const w = await worker();
  await w.at(0);
  await update(w);
  w.says.away = "status";
  await w.at(10);
  await w.at(20);
  expect(await trial()).toMatchObject({ failures: 2 });
  w.says.away = undefined;
  expect(await w.at(30)).toMatchObject({ outcome: "held" });
  // A pause and a resume give it another generation.
  await db.sql`UPDATE conditions.source_approval SET generation = generation + 1`;
  expect(await w.at(40)).toMatchObject({ outcome: "changed", asked: ["status"] });
  expect(await trial()).toMatchObject({ state: "qualified" });
}, 120_000);

it("stops at a limit its measurement does not fit, says so, and goes on once it does", async () => {
  await limits({ downloadPerDay: 20_000 });
  const w = await worker();
  const measured = await w.at(0);
  expect(measured).toMatchObject({ outcome: "held" });
  expect(measured.asked).toHaveLength(3);
  // What did not fit was not published.
  expect(await shown()).toEqual({ sites: 0, states: 0 });
  const stopped = (await trial())!;
  expect(stopped).toMatchObject({
    state: "over_limit",
    failures: 0,
    overLimit: { limit: "downloadPerDay", allowed: 20_000 },
  });
  const { needs = 0 } = stopped.overLimit!;
  expect(needs).toBeGreaterThan(20_000);
  // It asks for nothing more, however long it waits, and names the limit, the excess and the remedy.
  for (const minute of [10, DAY, 9 * DAY]) {
    const held = await w.at(minute);
    expect(held).toMatchObject({ outcome: "held", asked: [] });
    expect(held.error).toMatch(
      /its trial measured [\d.]+ kB of downloads a day.* more than the limit of 20\.0 kB\. Raise the limit by that much/,
    );
  }
  await limits({ downloadPerDay: Math.ceil(needs) });
  expect(await w.at(9 * DAY + 10)).toMatchObject({ outcome: "changed" });
  expect(await trial()).toMatchObject({ state: "qualified" });
  expect(await shown()).toEqual({ sites: 5, states: 4 });
}, 120_000);
