import { readFileSync } from "node:fs";
import { productionRegistry } from "@openconditions/model-registry";
import {
  ensureObservationPartitions,
  retentionClasses,
  syncSources,
} from "@openconditions/storage";
import { createTestDatabase, type TestDatabase } from "@openconditions/test-database";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { approveFeed } from "./helpers/authority.js";
import { repoFeed } from "./helpers/catalog.js";
import { age, scheduledWorker, standing } from "./helpers/scheduled-worker.js";
import { testStorage } from "./helpers/storage.js";

/** Live states beside a daily register that is cut elsewhere at every answer, so it is never believed. */
const START = Date.now() - 3 * 86_400_000;
const FIXTURES = new URL("../../../../packages/charging/src/__tests__/fixtures/", import.meta.url);
const fixture = (part: string) => readFileSync(new URL(`irve-${part}.csv`, FIXTURES), "utf8");

let db: TestDatabase;
beforeEach(async () => {
  db = await createTestDatabase();
  for (const now of [new Date(START), new Date()])
    await ensureObservationPartitions(db.sql, {
      now,
      classes: retentionClasses(productionRegistry()),
    });
  vi.spyOn(console, "warn").mockImplementation(() => {});
}, 120_000);
afterEach(async () => {
  vi.restoreAllMocks();
  await db?.close();
}, 30_000);

it("keeps the live states current beside a register that is held back for hours", async () => {
  const feed = repoFeed("fr-irve-charging");
  await db.sql`
    INSERT INTO conditions.instance_state (revision, capacity)
    VALUES (1, '{"databaseBytes":100000000000}')
    ON CONFLICT (id) DO UPDATE SET capacity = excluded.capacity`;
  await syncSources(db.sql, [feed]);
  await approveFeed(db.sql, feed);
  const [header, ...rows] = fixture("static").trimEnd().split("\n");
  const stationOf = (row: string) => row.match(/,(FR[A-Z0-9]+|AT[A-Z0-9]+),/)?.[1] ?? row;
  const byStation = new Map<string, string[]>();
  for (const row of rows)
    byStation.set(stationOf(row), [...(byStation.get(stationOf(row)) ?? []), row]);
  const stations = [...byStation.values()];
  let cut = false;
  let answers = 0;
  let state = "libre";
  const worker = await scheduledWorker(db.sql, feed, {
    start: START,
    storage: await testStorage(db.sql),
    answer(role, { now }) {
      if (role === "status") {
        const seen = new Date(now - 60_000).toISOString();
        return new Response(
          fixture("dynamic")
            .replace(/2026-10-0[^,]+/g, seen)
            .replace("en_service,libre", `en_service,${state}`),
        );
      }
      if (role !== "main") return new Response(fixture("tariffs"));
      if (!cut) return new Response(fixture("static"));
      // Two other stations each time.
      const at = (answers++ * 2) % 4;
      return new Response([header, ...stations.slice(at, at + 2).flat(), ""].join("\n"));
    },
  });
  const states = async () =>
    (
      await db.sql<{ v: string }[]>`
        SELECT value_text AS v FROM conditions.observation_latest
         WHERE source_id = ${feed.id} AND property = 'charging.evse_status'
         ORDER BY subject_key, qualifier_key`
    ).map((row) => row.v);
  const sites = async () =>
    (
      await db.sql`SELECT 1 FROM conditions.feature
                    WHERE source_id = ${feed.id} AND tombstoned_at IS NULL`
    ).length;

  expect((await worker.tick(0)).error).toBeUndefined();
  const [before, all] = [await states(), await sites()];
  const occupied = before.filter((v) => v === "occupied").length;
  let last = 0;
  cut = true;
  const asked: number[] = [];
  for (let minute = 1440; minute <= 1440 + 180; minute += 10) {
    await age(db.sql, feed.id, minute - last);
    last = minute;
    state = state === "libre" ? "occupe" : "libre";
    expect((await worker.tick(minute)).error, `minute ${minute}`).toBeUndefined();
    if (worker.asked.some((role) => role.startsWith("main"))) asked.push(minute - 1440);
    const now = await states();
    expect(now.filter((v) => v === "occupied")).toHaveLength(occupied + Number(state === "occupe"));
    expect(now).toHaveLength(before.length);
    const stands = await standing(db.sql, feed.id);
    expect(stands.readings).toBeGreaterThan(30);
    expect(await sites()).toBe(all);
    const [status] = await db.sql<{ error: string }[]>`
      SELECT last_error AS error FROM conditions.source_status WHERE source = ${feed.id}`;
    expect(status!.error).toMatch(/held back since/);
  }
  // Nothing came of its requests, so it is asked for again sooner than once a day, and ever less often.
  expect(asked.slice(0, 4)).toEqual([0, 10, 30, 70]);
}, 120_000);
