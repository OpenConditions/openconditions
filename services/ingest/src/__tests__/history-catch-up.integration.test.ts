import { coreLog } from "@openconditions/core/server";
import { productionRegistry } from "@openconditions/model-registry";
import {
  ensureObservationPartitions,
  retentionClasses,
  syncSources,
} from "@openconditions/storage";
import { createTestDatabase, type TestDatabase } from "@openconditions/test-database";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { maintainPartitionsAtBoot, startRecordJobs } from "../record-jobs.js";
import { catalogueSources } from "../sources.js";
import { testAuthority } from "./helpers/authority.js";
import { testPlan } from "./helpers/catalog.js";
import { flowFeed, flowPoller, type Site } from "./helpers/flow-poll.js";
import { testStorage } from "./helpers/storage.js";

/**
 * Speeds go on as soon as ingest does: after a stop that left their summaries
 * behind, and after a clock that was days off while the hourly job ran.
 */
const registry = productionRegistry();
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const sites: Site[] = [{ id: "s", line: [[5, 52]], lanes: [{ key: "l1", speed: 64, count: 2 }] }];

let db: TestDatabase;
beforeEach(async () => {
  db = await createTestDatabase({ pool: { max: 5 } });
  const { sql } = db;
  await ensureObservationPartitions(sql, {
    classes: retentionClasses(registry),
    now: new Date(),
  });
  await syncSources(sql, catalogueSources({ ...testPlan([]).catalog, feeds: [flowFeed()] }));
  await sql`
    INSERT INTO conditions.instance_state (revision, capacity)
    VALUES (1, '{"databaseBytes":100000000000}')
    ON CONFLICT (id) DO UPDATE SET capacity = excluded.capacity`;
  vi.spyOn(coreLog, "info").mockImplementation(() => {});
  vi.spyOn(coreLog, "warn").mockImplementation(() => {});
});
afterEach(async () => {
  vi.restoreAllMocks();
  await db?.close();
});

const frontier = async () => {
  const [row] = await db.sql<{ until: Date | null }[]>`
    SELECT finalized_before AS until FROM conditions.observation_rollup_progress
     WHERE period = 'hourly'`;
  return row?.until?.getTime() ?? Number.NaN;
};
const settled = (now: number) => Math.floor((now - 6 * HOUR) / HOUR) * HOUR;

/** The primary's jobs by a clock `off` by so much, and a guard that looks when told to. */
async function primary(off = 0) {
  const guard = await testStorage(db.sql);
  const stop = startRecordJobs(db.sql, db.sql, {
    registry,
    instanceId: "test.local",
    authority: await testAuthority(db.sql),
    guard,
    now: () => new Date(Date.now() + off),
  });
  return {
    guard,
    stop,
    poll: flowPoller(db.sql, ["speeds", "history"], undefined, { storage: guard }),
  };
}

it("closes what a day off left behind as it starts, and polls at once", async () => {
  await db.sql`INSERT INTO conditions.observation_rollup_progress (period, finalized_before)
    VALUES ('hourly', ${new Date(settled(Date.now()) - 20 * HOUR)})`;
  await maintainPartitionsAtBoot(db.sql, registry, () => new Date());
  const { guard, stop, poll } = await primary();
  await vi.waitFor(async () => expect(await frontier()).toBe(settled(Date.now())), 10_000);
  await guard.look();
  expect((await poll(new Date().toISOString(), sites)).outcome).toBe("changed");
  stop();
});

it("closes at once what a clock that was behind opened again", async () => {
  const { guard, stop, poll } = await primary();
  await vi.waitFor(async () => expect(await frontier()).toBe(settled(Date.now())), 10_000);
  // The hourly run of another process, two days behind.
  (await primary(-2 * DAY)).stop();
  await vi.waitFor(
    async () => expect(await frontier()).toBe(settled(Date.now() - 2 * DAY)),
    10_000,
  );
  await guard.look();
  await vi.waitFor(async () => expect(await frontier()).toBe(settled(Date.now())), 10_000);
  await guard.look();
  expect((await poll(new Date().toISOString(), sites)).outcome).toBe("changed");
  stop();
});

it("makes the days a clock ahead dropped before it opens their hours", async () => {
  const before = await primary();
  const history = () => db.sql`SELECT 1 FROM conditions.observation`;
  expect((await before.poll(new Date().toISOString(), sites)).outcome).toBe("changed");
  expect(await history()).toHaveLength(1);
  before.stop();
  for (const round of [1, 2]) {
    const ahead = await primary(3 * DAY);
    await vi.waitFor(
      async () => expect(await frontier(), `round ${round}`).toBe(settled(Date.now() + 3 * DAY)),
      10_000,
    );
    ahead.stop();
  }
  await vi.waitFor(async () => expect(await history()).toHaveLength(0), 10_000);
  const { stop, poll } = await primary();
  await vi.waitFor(async () => expect(await frontier()).toBe(settled(Date.now())), 10_000);
  expect((await poll(new Date(Date.now() + MINUTE).toISOString(), sites)).outcome).toBe("changed");
  expect(await history()).toHaveLength(1);
  stop();
});
