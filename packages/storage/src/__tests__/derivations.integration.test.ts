import { createTestDatabase, type TestDatabase } from "@openconditions/test-database";
import type postgres from "postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eraseRecord } from "../erase.js";
import { type LeftOutRecords, removeLeftOut } from "../left-out.js";
import { pruneObservationMetadata } from "../observation-cleanup.js";
import { ensureObservationPartitions, retentionClasses } from "../observation-partitions.js";
import { rollupObservations } from "../observation-rollup.js";
import { openSourcePublication } from "../publication.js";
import { writeSnapshot, writeSnapshotIn } from "../write-records.js";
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
  await sql`TRUNCATE conditions.observation_latest, conditions.contributor_receipt, conditions.observation_descriptor, conditions.observation, conditions.feature,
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
 * Starts a rollup, holds it inside its derivation before closing admission,
 * lets `remove` run into it, and lets the rollup go.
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
    ["the history an operator leaves out", leaveOut({ history: true }), 1],
    [
      "the readings an operator leaves out",
      leaveOut({ properties: new Set(["traffic.speed"]) }),
      0,
    ],
    ["the erasure of its site", () => eraseRecord(sql, { class: "feature", id: SITE }, writing), 0],
  ])("does not survive %s", async (_what, remove, expected) => {
    await removedMeanwhile(remove);
    for (const table of ["observation", "observation_descriptor", "observation_rollup_hourly"]) {
      expect(await sql`SELECT 1 FROM ${sql(`conditions.${table}`)}`, table).toHaveLength(0);
    }
    await pruneObservationMetadata(sql, { now: NOW, historyDays: 7 });
    // An operator who discards history alone still needs the latest credit.
    expect(await sql`SELECT id FROM conditions.contributor_receipt`).toHaveLength(expected);
  });
});

describe("admitting corrections while an hour closes", () => {
  const close = () => rollupObservations(sql, { registry, period: "hourly", now: new Date(NOW) });
  const corrected = (at: string, value: number) => {
    const draft = observationDraft(
      "traffic.speed",
      { type: "quantity", value, unit: "km/h" },
      { at, aggregation: "mean" },
    );
    return {
      ...draft,
      provenance: {
        ...(draft["provenance"] as object),
        attribution: { provider: "Revised", license: "CC-BY-4.0" },
      },
    };
  };
  const ctx = { ...writing, complete: false };
  const correction = corrected("2026-10-01T08:30:00Z", 44);

  it.each([true, false])(
    "waits for the first writer, including a sample before the old minimum (commit %s)",
    async (commit) => {
      let ready!: () => void;
      let release!: () => void;
      const started = new Promise<void>((resolve) => {
        ready = resolve;
      });
      const resume = new Promise<void>((resolve) => {
        release = resolve;
      });
      const writer = sql.begin(async (tx) => {
        const pub = await openSourcePublication(tx, [SOURCE]);
        const summary = await writeSnapshotIn(
          pub,
          SOURCE,
          { observations: [corrected("2026-09-30T23:59:00Z", 35), correction] },
          ctx,
        );
        expect(summary.observations.history).toBe(2);
        ready();
        await resume;
        if (!commit) throw new Error("cancel writer");
      });
      await Promise.race([started, writer]);
      let finished = false;
      const rolling = close().then((result) => {
        finished = true;
        return result;
      });
      try {
        await expect.poll(async () => finished || (await waiting()) > 0).toBe(true);
      } finally {
        release();
      }
      if (commit) await writer;
      else await expect(writer).rejects.toThrow("cancel writer");
      await rolling;
      expect(
        await sql`
      SELECT mean, sample_count, cardinality(contributor_receipt_ids) AS credits
        FROM conditions.observation_rollup_hourly ORDER BY hour_utc`,
      ).toEqual(
        commit
          ? [
              { mean: 35, sample_count: 1, credits: 1 },
              { mean: 40, sample_count: 2, credits: 2 },
            ]
          : [{ mean: 36, sample_count: 2, credits: 1 }],
      );
      expect(await close()).toEqual({ rows: 0 });
    },
  );

  it("refuses a concurrent credit correction and a new reading of a closed empty hour", async () => {
    const holder = await sql.reserve();
    await holder`BEGIN`;
    await holder`LOCK TABLE conditions.observation_rollup_hourly IN SHARE MODE`;
    const rolling = close();
    let done = false;
    const writer = (async () => {
      await expect.poll(waiting).toBe(1);
      return writeSnapshot(
        sql,
        SOURCE,
        {
          observations: [
            corrected("2026-10-01T08:30:00Z", 36),
            corrected("2026-10-01T09:30:00Z", 60),
          ],
        },
        ctx,
      ).finally(() => {
        done = true;
      });
    })();
    try {
      await expect.poll(async () => done || (await waiting()) === 2).toBe(true);
    } finally {
      await holder`COMMIT`;
      holder.release();
    }
    await rolling;
    expect((await writer).observations).toMatchObject({ history: 0, latest: 0, pastRollup: 2 });
    expect(await sql`SELECT 1 FROM conditions.observation`).toHaveLength(2);
    expect(
      await sql`SELECT DISTINCT o.extra #>> '{provenance,creditReceiptId}' = ANY(h.contributor_receipt_ids) AS captured
      FROM conditions.observation o JOIN conditions.observation_rollup_hourly h USING (series_id)`,
    ).toEqual([{ captured: true }]);
  });

  it("closes empty hours even before the first measurement", async () => {
    await sql`TRUNCATE conditions.observation`;
    await close();
    const late = await writeSnapshot(sql, SOURCE, { observations: [correction] }, ctx);
    expect(late.observations).toMatchObject({ pastRollup: 1, history: 0, latest: 0 });
  });
});

it("halts new history when closure is blocking a partition past its drop deadline, and resumes after catch-up", async () => {
  await sql`INSERT INTO conditions.observation_rollup_progress VALUES ('hourly','2026-09-28T01:00Z')`;
  const poll = () =>
    writeSnapshot(
      sql,
      SOURCE,
      {
        observations: [
          observationDraft(
            "traffic.speed",
            { type: "quantity", value: 55, unit: "km/h" },
            { at: "2026-10-01T16:00:00Z", aggregation: "mean" },
          ),
        ],
      },
      { ...writing, complete: false },
    );
  await expect(poll()).rejects.toThrow(/hourly rollup/);
  await rollupObservations(sql, { registry, period: "hourly", now: new Date(NOW) });
  expect((await poll()).observations.history).toBe(1);
});
