import { createTestDatabase, type TestDatabase } from "@openconditions/test-database";
import type postgres from "postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eraseRecord } from "../erase.js";
import { type LeftOutRecords, removeLeftOut } from "../left-out.js";
import { ensureObservationPartitions, retentionClasses } from "../observation-partitions.js";
import { rollupObservations } from "../observation-rollup.js";
import { writeSnapshot } from "../write-records.js";
import { featureDraft, observationDraft } from "./drafts.js";
import { historyRegistry } from "./history-registry.js";

const registry = historyRegistry();
const SOURCE = "nl-ndw-flow";
const SITE = `oc:feature:${SOURCE}:s1`;
const NOW = "2026-10-01T16:30:00.000Z";
const writing = { registry, instanceId: "test.local", now: NOW };

let db: TestDatabase;
let sql: postgres.Sql;

beforeAll(async () => {
  db = await createTestDatabase({ pool: { max: 6 } });
  sql = db.sql;
  const classes = retentionClasses(registry);
  await ensureObservationPartitions(sql, { classes, now: new Date(NOW) });
}, 120_000);

afterAll(async () => {
  await db?.close();
}, 30_000);

beforeEach(async () => {
  await sql`TRUNCATE conditions.observation_latest, conditions.observation, conditions.feature,
    conditions.observation_rollup_progress, conditions.federation_tombstone CASCADE`;
  const speed = (at: string) =>
    observationDraft(
      "traffic.speed",
      { type: "quantity", value: 36, unit: "km/h" },
      { at, aggregation: "mean" },
    );
  const observations = ["2026-10-01T08:00:00Z", "2026-10-01T08:30:00Z"].map(speed);
  await writeSnapshot(
    sql,
    SOURCE,
    { features: [featureDraft("s1", 1)], observations },
    { ...writing, complete: true },
  );
});

/** Transactions that wait for a lock now. */
const waiting = async () =>
  (
    await sql`SELECT 1 FROM pg_stat_activity
      WHERE datname = current_database() AND wait_event_type = 'Lock'`
  ).length;

/**
 * Starts a rollup, holds it once it has read and summarised the samples and
 * before it commits, lets `remove` run into it, and lets the rollup go.
 */
async function removedMeanwhile(remove: () => Promise<unknown>): Promise<void> {
  const holder = await sql.reserve();
  await holder`BEGIN`;
  // The rollup notes how far it got last, which this keeps it from.
  await holder`LOCK TABLE conditions.observation_rollup_progress IN SHARE ROW EXCLUSIVE MODE`;
  const rollup = rollupObservations(sql, { registry, period: "hourly", now: new Date(NOW) });
  await expect.poll(waiting).toBe(1);
  let removed = false;
  const removal = remove().then(() => {
    removed = true;
  });
  // Either it waits for the rollup, or nothing kept it from finishing first.
  await expect.poll(async () => removed || (await waiting()) === 2).toBe(true);
  await holder`COMMIT`;
  holder.release();
  expect(await rollup).toMatchObject({ rows: 1 });
  await removal;
}

const leaveOut = (left: Partial<LeftOutRecords>) => () =>
  removeLeftOut(
    sql,
    SOURCE,
    { properties: new Set(), components: false, situations: false, history: false, ...left },
    {
      registry,
      instanceId: "test.local",
      now: () => NOW,
      strip: (feature) => feature,
      stands: async () => true,
    },
  );

describe("a summary under way while what it read is removed", () => {
  it.each([
    ["the history an operator leaves out", leaveOut({ history: true })],
    ["the readings an operator leaves out", leaveOut({ properties: new Set(["traffic.speed"]) })],
    ["the erasure of its site", () => eraseRecord(sql, { class: "feature", id: SITE }, writing)],
  ])("does not survive %s", async (_what, remove) => {
    await removedMeanwhile(remove);
    for (const table of ["observation", "observation_rollup_hourly"]) {
      expect(await sql`SELECT 1 FROM ${sql(`conditions.${table}`)}`, table).toHaveLength(0);
    }
  });
});
