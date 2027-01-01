import {
  listLatestObservations,
  listSituations,
  type QueryRunner,
  readCoverage,
} from "@openconditions/core";
import { productionRegistry } from "@openconditions/model-registry";
import type postgres from "postgres";
import { beforeEach, expect, it } from "vitest";
import { LatestCache } from "../latest-cache.js";
import { sweepRecords } from "../sweep.js";
import { writeSnapshot } from "../write-records.js";
import { observationDraft, situationDraft } from "./drafts.js";
import { useStorageDatabase } from "./storage-database.integration.js";

/**
 * A record whose new draft nobody can store is still published, but not as it is
 * stored. The poll renews the source, and this one record stands only until the
 * polls before it would have carried it.
 */
const registry = productionRegistry();
const T0 = "2026-10-01T10:00:05.000Z";
const at = (minute: number) => new Date(Date.parse(T0) + minute * 60_000).toISOString();
const EVENTS = "nl-ndw-events";
const FLOW = "nl-ndw-flow";

let sql: postgres.Sql;
useStorageDatabase(registry, T0, (db) => {
  sql = db.sql;
});
beforeEach(async () => {
  await sql`TRUNCATE conditions.situation, conditions.observation_latest,
    conditions.source_status, conditions.source_endpoint CASCADE`;
});
const runner: QueryRunner = {
  execute: async (query: string, params?: unknown[]) =>
    (await sql.unsafe(query, params as never)) as never,
};

/** A poll that wrote `drafts`, and was then accepted, as its publication does in one transaction. */
async function poll(
  source: string,
  minute: number,
  drafts: Parameters<typeof writeSnapshot>[2],
  cache?: LatestCache,
) {
  const latestCache = cache?.begin(source);
  const { counts, rejected } = await writeSnapshot(sql, source, drafts, {
    registry,
    instanceId: "test.local",
    now: at(minute),
    complete: true,
    ...(latestCache ? { latestCache } : {}),
  });
  latestCache?.commit();
  await sql`
    INSERT INTO conditions.source_status
      (source, last_success_at, accepted_finished_at, accepted_cadence_sec,
       accepted_slowest_cadence_sec, accepted_freshness_window_sec, freshness_deadline)
    VALUES (${source}, ${at(minute)}, ${at(minute)}, 60, 60, 900, ${at(minute + 15)})
    ON CONFLICT (source) DO UPDATE SET accepted_finished_at = excluded.accepted_finished_at,
      freshness_deadline = excluded.freshness_deadline`;
  return { counts, rejected: rejected.length };
}
const sweep = (minute: number) =>
  sweepRecords(sql, {
    registry,
    instanceId: "test.local",
    now: at(minute),
    maxAgeSec: 3600,
    historyDays: 90,
  });
const listed = async (minute: number) =>
  (
    await listSituations(runner, {
      scope: "operator",
      sources: [EVENTS],
      at: new Date(at(minute)),
      limit: 10,
    })
  ).records.map((record) => (record["provenance"] as { recordId: string }).recordId);

const good = (local: string) => situationDraft(local);
const bad = (local: string) => situationDraft(local, { kind: "nothing-known" });

it("lapses by itself while its source stays current, and returns once it can be read", async () => {
  await poll(EVENTS, 0, { situations: [good("one"), good("two")] });
  // Every poll from now on states the first one in a way nobody can store.
  for (let minute = 20; minute <= 100; minute += 20) {
    expect(await poll(EVENTS, minute, { situations: [bad("one"), good("two")] })).toMatchObject({
      rejected: 1,
      counts: { situation: { withdrawn: 0, updated: 0 } },
    });
    // An hour from the last poll that confirmed it.
    expect(await listed(minute)).toEqual(minute < 60 ? ["one", "two"] : ["two"]);
  }
  expect(await sweep(100)).toMatchObject({ expired: 1, orphaned: 0 });
  expect(await poll(EVENTS, 120, { situations: [bad("one"), good("two")] })).toMatchObject({
    rejected: 1,
    counts: { situation: { restored: 0, unchanged: 1 } },
  });
  expect(await listed(120)).toEqual(["two"]);
  await poll(EVENTS, 140, { situations: [good("one"), good("two")] });
  expect(await listed(190)).toEqual(["one", "two"]);
});

it("stands on as soon as one poll reads it again, and never longer than it says itself", async () => {
  const own = (local: string, minute: number) =>
    situationDraft(local, { freshness: { fetchedAt: T0, expiresAt: at(minute) } });
  await poll(EVENTS, 0, { situations: [good("one"), own("short", 30)] });
  await poll(EVENTS, 20, {
    situations: [bad("one"), { ...own("short", 30), kind: "nothing-known" }],
  });
  expect(await listed(25)).toEqual(["one", "short"]);
  expect(await listed(35)).toEqual(["one"]);
  // Unchanged, it takes no revision: only its deadline goes.
  expect(await poll(EVENTS, 40, { situations: [good("one")] })).toMatchObject({
    counts: { situation: { updated: 0, unchanged: 1 } },
  });
  expect(await listed(90)).toEqual(["one"]);
});

it("does the same for a reading, also where the writer remembers it", async () => {
  const speed = (minute: number, unit = "km/h") =>
    observationDraft("traffic.speed", { type: "quantity", value: 50, unit }, { at: at(minute) });
  const current = async (minute: number) =>
    (
      await listLatestObservations(runner, registry, {
        scope: "operator",
        sources: [FLOW],
        at: new Date(at(minute)),
        limit: 10,
      })
    ).records.length;
  const cache = new LatestCache(100);
  for (const minute of [0, 5]) await poll(FLOW, minute, { observations: [speed(0)] }, cache);
  for (const minute of [10, 20, 30])
    expect(
      await poll(FLOW, minute, { observations: [speed(minute, "furlongs")] }, cache),
    ).toMatchObject({ rejected: 1 });
  // Half an hour from the last poll that confirmed it.
  expect([await current(34), await current(36)]).toEqual([1, 0]);
  await poll(FLOW, 40, { observations: [speed(0)] }, cache);
  expect(await current(69)).toBe(1);
});

it("counts records as fresh no longer than the source's polls carry them", async () => {
  await poll(EVENTS, 0, { situations: [good("one")] });
  await sql`UPDATE conditions.source_status SET freshness_deadline = ${at(120)}`;
  const [row] = await readCoverage(runner, { scope: "operator", at: new Date(at(10)) });
  expect(row).toMatchObject({ class: "situation", records: 1, freshUntil: at(60) });
});
