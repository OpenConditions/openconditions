import { createTestDatabase, type TestDatabase } from "@openconditions/test-database";
import postgres from "postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eraseRecord } from "../erase.js";
import { type LeftOutRecords, removeLeftOut } from "../left-out.js";
import { pruneObservationMetadata } from "../observation-cleanup.js";
import {
  dropExpiredObservationPartitions,
  ensureObservationPartitions,
  retentionClasses,
} from "../observation-partitions.js";
import { overdueHistoryWork, rollupObservations } from "../observation-rollup.js";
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

/** Starts a rollup, holds it inside its derivation, lets `remove` run into it, and lets the rollup go. */
async function removedMeanwhile(remove: () => Promise<unknown>): Promise<void> {
  const holder = await sql.reserve();
  await holder`BEGIN`;
  // The rollup writes its summaries there, which this keeps it from.
  await holder`LOCK TABLE conditions.observation_rollup_hourly IN SHARE MODE`;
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

  /** A poll that has written `observations` and goes on until it is let go. */
  async function polling(observations: Record<string, unknown>[]) {
    let ready!: () => void;
    let release!: (commit: boolean) => void;
    const started = new Promise<void>((resolve) => {
      ready = resolve;
    });
    const resume = new Promise<boolean>((resolve) => {
      release = resolve;
    });
    const ended = sql.begin(async (tx) => {
      const pub = await openSourcePublication(tx, [SOURCE]);
      const summary = await writeSnapshotIn(pub, SOURCE, { observations }, ctx);
      expect(summary.observations.history).toBe(observations.length);
      ready();
      if (!(await resume)) throw new Error("cancel writer");
    });
    await Promise.race([started, ended]);
    return { ended, release };
  }

  it.each([true, false])(
    "lets the first writer finish, including a sample before the old minimum (commit %s)",
    async (commit) => {
      const writer = await polling([corrected("2026-09-30T23:59:00Z", 35), correction]);
      // It says so at once, and has closed nothing.
      expect(await close()).toEqual({ rows: 0, waiting: true });
      expect(await close()).toEqual({ rows: 0, waiting: true });
      writer.release(commit);
      if (commit) await writer.ended;
      else await expect(writer.ended).rejects.toThrow("cancel writer");
      expect(await close()).toMatchObject({ rows: commit ? 2 : 1 });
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

  it("holds up no other source meanwhile, which keeps to the closing that was announced", async () => {
    const other = "be-miv-flow";
    const hasty = postgres(db.url, {
      max: 1,
      onnotice: () => {},
      connection: { lock_timeout: 1 } as never,
    });
    const writer = await polling([correction]);
    try {
      expect(await close()).toEqual({ rows: 0, waiting: true });
      const readings = ["2026-10-01T08:45:00Z", "2026-10-01T15:45:00Z"].map((at) =>
        observationDraft(
          "traffic.speed",
          { type: "quantity", value: 70, unit: "km/h" },
          {
            at,
            aggregation: "mean",
            sourceId: other,
            subject: { kind: "feature", featureId: `oc:feature:${other}:s1` },
          },
        ),
      );
      // It may wait for no lock at all.
      const { observations } = await writeSnapshot(hasty, other, { observations: readings }, ctx);
      expect(observations).toMatchObject({ history: 1, pastRollup: 1, latest: 1 });
    } finally {
      writer.release(true);
      await writer.ended;
      await hasty.end();
    }
    // That one joined the epoch after: it is not waited for, however long it takes.
    expect(await close()).toMatchObject({ rows: 1 });
  });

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
    expect((await writer).observations).toMatchObject({ history: 0, latest: 1, pastRollup: 2 });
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
    expect(late.observations).toMatchObject({ pastRollup: 1, history: 0, latest: 1 });
  });
});

it("takes back what a clock that ran ahead closed, and shows the readings meanwhile", async () => {
  const rollUp = (now: string) =>
    rollupObservations(sql, { registry, period: "hourly", now: new Date(now) });
  const poll = async (at: string, value: number) =>
    (
      await writeSnapshot(
        sql,
        SOURCE,
        {
          observations: [
            observationDraft(
              "traffic.speed",
              { type: "quantity", value, unit: "km/h" },
              { at, aggregation: "mean" },
            ),
          ],
        },
        { ...writing, now: at, complete: false },
      )
    ).observations;
  const summaries = () => sql`
    SELECT hour_utc, sample_count, mean FROM conditions.observation_rollup_hourly ORDER BY hour_utc`;
  const day = (ms: number) => new Date(Date.parse(NOW) + ms).toISOString();
  const HOUR = 3_600_000;
  expect((await poll(day(0), 50)).history).toBe(1);
  // A day ahead, it closes the hour that is still being measured.
  await rollUp(day(24 * HOUR));
  // The clock is right again. The reading is no history for now, and the speed of now all the same.
  expect(await poll(day(600_000), 60)).toMatchObject({ history: 0, pastRollup: 1, latest: 1 });
  expect(
    await sql`SELECT value_num FROM conditions.observation_latest WHERE property = 'traffic.speed'`,
  ).toEqual([{ value_num: 60 }]);
  await rollUp(day(900_000));
  expect(await poll(day(1_200_000), 70)).toMatchObject({ history: 1, pastRollup: 0 });
  // And the hour is closed again when it is over, from all that was kept of it.
  await rollUp(day(8 * HOUR));
  expect((await summaries()).at(-1)).toMatchObject({ sample_count: 2, mean: 60 });
});

describe("an hour that is closed again after its day was dropped", () => {
  const HOUR = 3_600_000;
  const at = (ms: number) => new Date(Date.parse(NOW) + ms);
  const close = (ms: number) =>
    rollupObservations(sql, { registry, period: "hourly", now: at(ms) });
  const poll = (...readings: [minute: number, value: number][]) =>
    writeSnapshot(
      sql,
      SOURCE,
      {
        observations: readings.map(([minute, value]) =>
          observationDraft(
            "traffic.speed",
            { type: "quantity", value, unit: "km/h" },
            { at: `2026-10-01T16:${String(minute).padStart(2, "0")}:00Z`, aggregation: "mean" },
          ),
        ),
      },
      { ...writing, complete: false },
    );
  const summary = async () =>
    (
      await sql`SELECT sample_count AS n, mean FROM conditions.observation_rollup_hourly
         WHERE hour_utc = '2026-10-01T16:00:00Z'`
    )[0];

  beforeEach(async () => {
    await sql`TRUNCATE conditions.observation_rollup_hourly`;
    const classes = retentionClasses(registry);
    await poll([10, 40], [11, 50], [12, 60]);
    // By a clock three days ahead the hour is over, and its day past its time.
    await close(72 * HOUR);
    expect(await summary()).toEqual({ n: 3, mean: 50 });
    const { dropped } = await dropExpiredObservationPartitions(sql, {
      now: at(72 * HOUR),
      registry,
    });
    expect(dropped).toContain("observation_r1_d20261001");
    await ensureObservationPartitions(sql, { classes, now: at(0) });
    await close(0);
  });

  it("keeps its summary of more readings than came since", async () => {
    await poll([30, 100]);
    await close(8 * HOUR);
    expect(await summary()).toEqual({ n: 3, mean: 50 });
  });

  it("takes as many or more, so that a correction counts", async () => {
    await poll([30, 100], [31, 110], [32, 120]);
    await close(8 * HOUR);
    expect(await summary()).toEqual({ n: 3, mean: 110 });
  });

  it("begins anew with fewer where the history was removed meanwhile", async () => {
    const left = { properties: new Set<string>(), components: false, situations: false };
    await removeLeftOut(
      sql,
      SOURCE,
      { ...left, history: true },
      {
        registry,
        instanceId: "test.local",
        now: () => NOW,
        strip: (feature) => feature,
        stands: async () => true,
      },
    );
    expect(await summary()).toBeUndefined();
    await poll([30, 100]);
    await close(8 * HOUR);
    expect(await summary()).toEqual({ n: 1, mean: 100 });
  });
});

it("names a closing that was missed more than once", async () => {
  const overdue = (now: string) => overdueHistoryWork(sql, { registry, now: new Date(now) });
  // Readings since 08:00, whose hour can close at 15:00.
  expect(await overdue("2026-10-01T16:59:00Z")).toEqual([]);
  expect(await overdue("2026-10-01T17:00:00Z")).toEqual([
    { work: "hourly_summaries", since: "2026-10-01T15:00:00.000Z" },
  ]);
  await rollupObservations(sql, {
    registry,
    period: "hourly",
    now: new Date("2026-10-01T17:00:00Z"),
  });
  expect(await overdue("2026-10-01T17:00:00Z")).toEqual([]);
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
