import {
  buildRegistry,
  defineDomain,
  defineProperty,
  kernelModule,
  type Retention,
} from "@openconditions/model";
import { productionRegistry } from "@openconditions/model-registry";
import { createTestDatabase } from "@openconditions/test-database";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { stopDerivations } from "../derivations.js";
import {
  analyzeClosedObservationPartitions,
  deleteSeriesHistory,
  dropExpiredObservationPartitions,
  ensureObservationPartitions,
  maintainObservationPartitions,
  partitionCoverage,
  partitionCovers,
  retentionClasses,
  retentionDaysOf,
} from "../observation-partitions.js";
import { overdueHistoryWork, rollupObservations } from "../observation-rollup.js";
import { writeSnapshot } from "../write-records.js";
import { observationDraft } from "./drafts.js";

let db: Awaited<ReturnType<typeof createTestDatabase>>;
let sql: postgres.Sql;

beforeAll(async () => {
  db = await createTestDatabase();
  sql = db.sql;
}, 120_000);

afterAll(async () => {
  await db?.close();
}, 30_000);

const removeHistory = (sql: postgres.Sql, ids: readonly string[]) =>
  sql.begin(async (tx) => deleteSeriesHistory(await stopDerivations(tx), ids));

const NOW = new Date("2026-10-01T12:00:00Z");

/** A class cut into days, or for the days it keeps everything into months. */
const daily = (days: number) => ({ days, hourly: false });

/** A registry whose properties keep the retention classes `retentions` declare. */
function registryKeeping(retentions: Record<string, Retention | undefined>) {
  return buildRegistry([
    kernelModule,
    {
      name: "test",
      entries: [
        defineDomain({ code: "roads", description: "x" }),
        ...Object.entries(retentions).map(([code, retention]) =>
          defineProperty({
            code,
            domain: "roads",
            version: "1.0",
            description: "x",
            result: { type: "quantity", unit: "km/h" },
            subjects: [{ kind: "location" }],
            ...(retention === undefined ? {} : { retention }),
          }),
        ),
      ],
    },
  ]);
}

// Classes 0, 2 (rolled up), 3 and 5, as the maintenance below exercises them.
const registry = registryKeeping({
  "t.every": undefined,
  "t.speed": { rawDays: 2, rollup: { period: "hourly" } },
  "t.three": { rawDays: 3 },
  "t.five": { rawDays: 5 },
});

async function insertReading(retentionDays: number, start: string) {
  await sql`
    INSERT INTO conditions.observation (descriptor_id, series_id, retention_days, phenomenon_start,
      fetched_at, recorded_at, temporality, aggregation, value_num)
    VALUES (1, 1, ${retentionDays}, ${start}, now(), now(), 'live', 'mean', 42)`;
}

describe("partitionCovers", () => {
  const now = NOW.getTime();

  it("matches the days a finite class keeps and the look-ahead", () => {
    expect(partitionCovers(daily(2), Date.parse("2026-09-29T00:00:00Z"), now, 1)).toBe(true);
    expect(partitionCovers(daily(2), Date.parse("2026-09-28T23:59:59Z"), now, 1)).toBe(false);
    expect(partitionCovers(daily(2), Date.parse("2026-10-02T23:59:59Z"), now, 1)).toBe(true);
    expect(partitionCovers(daily(2), Date.parse("2026-10-03T00:00:00Z"), now, 1)).toBe(false);
  });

  it("matches the months the keep-everything class keeps", () => {
    expect(partitionCovers(daily(0), Date.parse("2026-09-01T00:00:00Z"), now, 1)).toBe(true);
    expect(partitionCovers(daily(0), Date.parse("2026-08-31T23:59:59Z"), now, 1)).toBe(false);
    expect(partitionCovers(daily(0), Date.parse("2026-10-31T23:59:59Z"), now, 1)).toBe(true);
  });

  it("answers as partitionCovers with each class's window worked out once", () => {
    const covers = partitionCoverage(registry, now);
    const edges = [
      "2026-08-31T23:59:59Z",
      "2026-09-01T00:00:00Z",
      "2026-09-28T23:59:59Z",
      "2026-09-29T00:00:00Z",
      "2026-10-02T23:59:59Z",
      "2026-10-03T00:00:00Z",
      "2026-10-17T23:59:59Z",
      "2026-10-18T00:00:00Z",
      "2026-11-30T23:59:59Z",
      "2026-12-01T00:00:00Z",
    ].map(Date.parse);
    for (const cls of retentionClasses(registry))
      for (const start of edges) {
        expect(covers(cls.days, start)).toBe(partitionCovers(cls, start, now));
      }
    // A class no property has holds nothing.
    expect(covers(30, now)).toBe(false);
  });
});

describe("retention classes", () => {
  it("come from the registry: raw days, 0 to keep everything, none for latest-only", () => {
    expect(retentionDaysOf(registry.property("t.speed")!)).toBe(2);
    expect(retentionDaysOf(registry.property("t.every")!)).toBe(0);
    expect(retentionDaysOf({ retention: { latestOnly: true } })).toBeUndefined();
    expect(retentionDaysOf({ retention: { changeOnly: true, latestOnly: true } })).toBeUndefined();
    expect(retentionClasses(registry)).toEqual([daily(0), daily(2), daily(3), daily(5)]);
  });

  it("are the speed's raw day alone in production, cut into hours", () => {
    const production = productionRegistry();
    expect(retentionDaysOf(production.property("traffic.speed")!)).toBe(1);
    expect(retentionClasses(production)).toEqual([{ days: 1, hourly: true }]);
  });

  it("are cut into hours only for a property that keeps its hours' histograms", () => {
    const mixed = registryKeeping({
      "t.dense": { rawDays: 1, rollup: { period: "hourly", histogram: { binWidth: 2 } } },
      "t.beside": { rawDays: 1 },
      "t.rolled": { rawDays: 7, rollup: { period: "hourly" } },
    });
    expect(retentionClasses(mixed)).toEqual([{ days: 1, hourly: true }, daily(7)]);
  });
});

describe("observation partitions", () => {
  it("creates each window once and drops only expired days, keeping the unbounded months", async () => {
    const created = await ensureObservationPartitions(sql, {
      classes: [daily(0), daily(2)],
      now: NOW,
      aheadDays: 1,
    });
    expect(created).toEqual([
      "observation_r0",
      "observation_r0_m202609",
      "observation_r0_m202610",
      "observation_r2",
      "observation_r2_d20260929",
      "observation_r2_d20260930",
      "observation_r2_d20261001",
      "observation_r2_d20261002",
      "observation_r2_d20261003",
    ]);
    await insertReading(2, "2026-09-29T00:00:00Z");
    await insertReading(2, "2026-10-02T23:59:59Z");
    await insertReading(0, "2026-09-01T00:00:00Z");
    await expect(insertReading(2, "2026-10-04T00:00:00Z")).rejects.toThrow(/no partition/);
    await expect(insertReading(7, "2026-10-01T00:00:00Z")).rejects.toThrow(/no partition/);
    expect(
      await ensureObservationPartitions(sql, {
        classes: [daily(0), daily(2)],
        now: NOW,
        aheadDays: 1,
      }),
    ).toEqual([]);

    const drop = async (at: string) =>
      (await dropExpiredObservationPartitions(sql, { now: new Date(at), registry })).dropped;
    await sql`INSERT INTO conditions.observation_rollup_progress (period, finalized_before)
      VALUES ('hourly', '2026-10-02T00:00:00Z')`;
    expect(await drop("2026-10-02T00:30:00Z")).toEqual([]);
    // The 29th's readings are all two days old by the 1st at midnight; an hour
    // later than that (a poll begun before maintenance ran) it goes.
    expect(await drop("2026-10-02T12:00:00Z")).toEqual(["observation_r2_d20260929"]);
    const [row] = await sql`SELECT count(*)::int AS count FROM conditions.observation`;
    expect(row?.["count"]).toBe(2);
    expect(await drop("2027-06-01T00:00:00Z")).not.toContain("observation_r0_m202609");
    await sql`DELETE FROM conditions.observation_rollup_progress`;
  });

  it("keep a day of a rolled-up property until the rollup has passed it, unless it holds nothing", async () => {
    // Class 2 holds t.speed, which rolls up hourly.
    await ensureObservationPartitions(sql, { classes: [daily(2)], now: NOW, aheadDays: 1 });
    await insertReading(2, "2026-09-30T08:00:00Z");
    const drop = async (at: string) =>
      (await dropExpiredObservationPartitions(sql, { now: new Date(at), registry })).dropped;
    expect(await drop("2026-10-05T00:30:00Z")).toEqual([
      "observation_r2_d20260929",
      "observation_r2_d20261001",
    ]);
    await sql`INSERT INTO conditions.observation_rollup_progress (period, finalized_before)
      VALUES ('hourly', '2026-09-30T23:00:00Z')`;
    expect(await drop("2026-10-05T00:30:00Z")).toEqual([]);
    await sql`UPDATE conditions.observation_rollup_progress SET finalized_before = '2026-10-01T00:00:00Z'`;
    expect(await drop("2026-10-05T00:30:00Z")).toEqual(["observation_r2_d20260930"]);
    await sql`DELETE FROM conditions.observation_rollup_progress`;
  });
});

describe("partition maintenance an hour away from a write", () => {
  const HOUR = 3_600_000;
  const inserted = new Set<string>();

  /**
   * Inserts a reading at every hour the writer counts as covered at `writerAt`,
   * in one statement: it fails as a whole if any of those hours has no partition.
   */
  async function writeEverythingCovered(days: number, writerAt: string) {
    const at = Date.parse(writerAt);
    const starts: string[] = [];
    for (let t = at - (days + 2) * 24 * HOUR; t < at + 20 * 24 * HOUR; t += HOUR) {
      const start = new Date(t).toISOString();
      if (!partitionCovers(daily(days), t, at) || inserted.has(`${days}${start}`)) continue;
      inserted.add(`${days}${start}`);
      starts.push(start);
    }
    expect(starts.length).toBeGreaterThan(0);
    await sql`
      INSERT INTO conditions.observation (descriptor_id, series_id, retention_days, phenomenon_start,
        fetched_at, recorded_at, temporality, aggregation, value_num)
      SELECT 1, 1, ${days}, start, now(), now(), 'live', 'mean', 42
        FROM unnest(${starts}::timestamptz[]) AS start`;
  }

  async function maintain(days: number, at: string) {
    await ensureObservationPartitions(sql, { classes: [daily(days)], now: new Date(at) });
    await dropExpiredObservationPartitions(sql, { now: new Date(at), registry });
  }

  it("holds the look-ahead a writer counts on just after midnight, before the next run", async () => {
    await maintain(5, "2026-11-01T23:05:00Z");
    await writeEverythingCovered(5, "2026-11-02T00:02:00Z");
  });

  it("keeps the oldest day a poll begun before midnight still counts on", async () => {
    await maintain(3, "2026-11-01T23:05:00Z");
    await maintain(3, "2026-11-02T00:05:00Z");
    await writeEverythingCovered(3, "2026-11-01T23:59:00Z");
  });

  it("holds next month's keep-everything partition before the look-ahead reaches it", async () => {
    await maintain(0, "2026-11-14T23:05:00Z");
    await writeEverythingCovered(0, "2026-11-15T00:02:00Z");
  });
});

describe("a retention class no property keeps", () => {
  const production = registryKeeping({
    "t.speed": { rawDays: 1, rollup: { period: "hourly" } },
  });
  const partitions = async () =>
    (
      await sql<{ name: string }[]>`
        SELECT relname AS name FROM pg_class
         WHERE relnamespace = 'conditions'::regnamespace AND relkind IN ('r', 'p')
           AND relname ~ '^observation_r[0-9]'
         ORDER BY relname`
    ).map((r) => r.name);

  it("goes whole, but for a day holding readings of a rolled-up property the rollup has not reached", async () => {
    await ensureObservationPartitions(sql, {
      classes: [daily(0), daily(1), daily(2), daily(7)],
      now: NOW,
      aheadDays: 1,
    });
    await sql`
      INSERT INTO conditions.observation_latest (publication_version, selection_version, deadline_version,
        series_id, subject_key, property, source_id,
        subject_kind, reading, template, template_hash, access_mode, result_type,
        effective_from, since_at)
      VALUES (1, 1, 1, 100, 'loc:x', 't.speed', 'src', 'location', '{}', '{}', 'h', 'bulk', 'quantity',
        '2026-10-01T08:00:00Z', '2026-10-01T08:00:00Z')`;
    await sql`
      INSERT INTO conditions.observation (descriptor_id, series_id, retention_days, phenomenon_start,
        fetched_at, recorded_at, temporality, aggregation, value_num)
      VALUES (1, 100, 7, '2026-10-01T08:00:00Z', now(), now(), 'live', 'mean', 90),
             (1, 1, 7, '2026-09-30T08:00:00Z', now(), now(), 'live', 'mean', 90)`;
    await sql`INSERT INTO conditions.observation_rollup_progress (period, finalized_before)
      VALUES ('hourly', '2026-10-01T06:00:00Z')`;
    const drop = async () =>
      (await dropExpiredObservationPartitions(sql, { now: NOW, registry: production })).dropped;

    const dropped = await drop();
    expect(dropped).toEqual(
      expect.arrayContaining(["observation_r0", "observation_r0_m202609", "observation_r2"]),
    );
    expect(dropped).toContain("observation_r7_d20260930");
    expect(await partitions()).toEqual([
      "observation_r1",
      "observation_r1_d20260930",
      "observation_r1_d20261001",
      "observation_r1_d20261002",
      "observation_r1_d20261003",
      "observation_r7",
      "observation_r7_d20261001",
    ]);

    await sql`UPDATE conditions.observation_rollup_progress SET finalized_before = '2026-10-01T09:00:00Z'`;
    expect(await drop()).toEqual(["observation_r7_d20261001", "observation_r7"]);
    expect((await partitions()).filter((n) => n.startsWith("observation_r7"))).toEqual([]);
    await sql`DELETE FROM conditions.observation_rollup_progress`;
  });
});

describe("analysis of closed partitions", () => {
  const DAY = 86_400_000;
  // Days ahead of the clock, so that an analysis today comes before the day ends.
  const day = Math.floor(Date.now() / DAY) * DAY + 2 * DAY;
  const name = (t: number) =>
    `observation_r9_d${new Date(t).toISOString().slice(0, 10).replaceAll("-", "")}`;
  const before = name(day - DAY);
  const closing = name(day);
  const open = name(day + DAY);

  /**
   * Inserts `n` readings at `at` and waits until the statistics count them: a
   * backend reports its changes when it goes idle, not when it commits.
   */
  async function insert(at: number, n: number) {
    const partition = name(Math.floor(at / DAY) * DAY);
    const changed = async () => {
      const [row] = await sql<{ n: string }[]>`
        SELECT n_mod_since_analyze AS n FROM pg_stat_user_tables WHERE relname = ${partition}`;
      return Number(row?.n ?? 0);
    };
    const expected = (await changed()) + n;
    await sql.begin(async (tx) => {
      await tx`
        INSERT INTO conditions.observation (descriptor_id, series_id, retention_days, phenomenon_start,
          fetched_at, recorded_at, temporality, aggregation, value_num)
        SELECT 1, g, 9, ${new Date(at).toISOString()}::timestamptz, now(), now(), 'live', 'mean', 42
          FROM generate_series(1, ${n}) g`;
      await tx`SELECT pg_stat_force_next_flush()`;
    });
    for (let tries = 0; (await changed()) < expected; tries++) {
      if (tries === 50) throw new Error(`${partition}: the statistics never counted ${n} readings`);
      await new Promise((r) => setTimeout(r, 100));
    }
  }

  beforeAll(async () => {
    await ensureObservationPartitions(sql, { classes: [daily(9)], now: new Date(day) });
    // Autovacuum stays out: the test decides when each partition was last analyzed.
    for (const p of [before, closing, open]) {
      await sql.unsafe(`ALTER TABLE conditions.${p} SET (autovacuum_enabled = false)`);
    }
    await insert(day - DAY + 3_600_000, 10);
    await insert(day + 3_600_000, 1000);
    // Analyzed while the day is still being written, as autovacuum does.
    await sql.unsafe(`ANALYZE conditions.${closing}`);
    // Its last hours, written after that analysis.
    await insert(day + 23 * 3_600_000, 50);
    await insert(day + DAY + 3_600_000, 10);
  });

  it("analyzes changed and never-analyzed days once after close and skips open days", async () => {
    const analyzed = await analyzeClosedObservationPartitions(sql, {
      now: new Date(day + DAY + 5 * 60_000),
    });
    expect(analyzed).toEqual(expect.arrayContaining([before, closing]));
    expect(analyzed).not.toContain(open);
    const [stats] = await sql<{ reltuples: number }[]>`
      SELECT reltuples FROM pg_class WHERE relname = ${closing}`;
    expect(stats!.reltuples).toBe(1050);

    const repeated = await analyzeClosedObservationPartitions(sql, {
      now: new Date(day + DAY + 65 * 60_000),
    });
    expect(repeated).not.toContain(before);
    expect(repeated).not.toContain(closing);
    expect(repeated).not.toContain(open);
  });
});

describe("partition maintenance by two services at once", () => {
  it("creates each partition once, whichever of them makes it", async () => {
    const own = await createTestDatabase();
    try {
      const registry = productionRegistry();
      const [a, b] = await Promise.all([
        maintainObservationPartitions(own.sql, registry, NOW),
        maintainObservationPartitions(own.sql, registry, NOW),
      ]);
      const created = [...a!.created, ...b!.created];
      expect(created.length).toBeGreaterThan(0);
      expect(new Set(created).size).toBe(created.length);
      // They take turns at each partition, so either may make some of them, and none is missing.
      expect(await maintainObservationPartitions(own.sql, registry, NOW)).toEqual({
        created: [],
        dropped: [],
        busy: [],
      });
    } finally {
      await own.close();
    }
  }, 120_000);
});

describe("days cut into hours", () => {
  const production = productionRegistry();
  let own: Awaited<ReturnType<typeof createTestDatabase>>;

  beforeAll(async () => {
    own = await createTestDatabase();
    await maintain("2026-10-01T23:05:00Z");
  }, 120_000);

  afterAll(async () => {
    await own?.close();
  }, 30_000);

  const maintain = (at: string) => maintainObservationPartitions(own.sql, production, new Date(at));

  const rollUp = (at: string) =>
    rollupObservations(own.sql, { period: "hourly", registry: production, now: new Date(at) });

  /** Writes a poll of one sensor's speeds at `now`, as an importer does. */
  async function poll(now: string, sensor: string, ...starts: string[]) {
    const summary = await writeSnapshot(
      own.sql,
      "nl-ndw-flow",
      {
        observations: starts.map((at, i) =>
          observationDraft(
            "traffic.speed",
            { type: "quantity", value: 80 + i, unit: "km/h" },
            {
              at,
              aggregation: "mean",
              subject: { kind: "feature", featureId: `oc:feature:nl-ndw-flow:${sensor}` },
            },
          ),
        ),
      },
      { registry: production, instanceId: "test.local", now, complete: false },
    );
    expect(summary.rejected).toEqual([]);
    return summary.observations;
  }

  /** The partition each of a sensor's readings is in, in order of time. */
  async function hoursOf(sensor: string) {
    const rows = await own.sql<{ partition: string }[]>`
      SELECT o.tableoid::regclass::text AS partition
        FROM conditions.observation o JOIN conditions.observation_latest l USING (series_id)
       WHERE l.subject_key = ${`feature:oc:feature:nl-ndw-flow:${sensor}`}
       ORDER BY o.phenomenon_start`;
    return rows.map((r) => r.partition.replace("conditions.", ""));
  }

  const days = async () =>
    (
      await own.sql<{ name: string; hours: number }[]>`
        SELECT d.relname AS name,
               (SELECT count(*)::int FROM pg_inherits h WHERE h.inhparent = d.oid) AS hours
          FROM pg_inherits i JOIN pg_class d ON d.oid = i.inhrelid
         WHERE i.inhparent = 'conditions.observation_r1'::regclass
         ORDER BY d.relname`
    ).map((d) => ({ ...d }));

  it("have their 24 hours from the start, for a few days only, and no gap between them", async () => {
    expect(await days()).toEqual(
      ["20260930", "20261001", "20261002", "20261003"].map((day) => ({
        name: `observation_r1_d${day}`,
        hours: 24,
      })),
    );
    const readings = await own.sql<{ partition: string }[]>`
      INSERT INTO conditions.observation (descriptor_id, series_id, retention_days, phenomenon_start,
        fetched_at, recorded_at, temporality, aggregation, value_num)
      SELECT 1, 900001, 1, at, now(), now(), 'live', 'mean', 42
        FROM generate_series('2026-09-30T00:00:00Z'::timestamptz, '2026-10-03T23:59:00Z', '30 min') at
      RETURNING tableoid::regclass::text AS partition`;
    expect(readings).toHaveLength(4 * 48);
    expect(new Set(readings.map((r) => r.partition)).size).toBe(4 * 24);
    await removeHistory(own.sql, ["900001"]);
  });

  it("keep one key over a series' hours, in every partition", async () => {
    const [keys] = await own.sql<{ missing: number }[]>`
      SELECT count(*) FILTER (WHERE pg_get_constraintdef(k.oid) IS DISTINCT FROM
               'PRIMARY KEY (series_id, phenomenon_start, issued_at, retention_days)')::int AS missing
        FROM pg_partition_tree('conditions.observation') t
        LEFT JOIN pg_constraint k ON k.conrelid = t.relid AND k.contype = 'p'`;
    expect(keys).toEqual({ missing: 0 });
    const insert = () => own.sql`
      INSERT INTO conditions.observation (descriptor_id, series_id, retention_days, phenomenon_start,
        fetched_at, recorded_at, temporality, aggregation, value_num)
      VALUES (1, 900002, 1, '2026-10-01T10:59:59Z', now(), now(), 'live', 'mean', 42)`;
    await insert();
    await expect(insert()).rejects.toMatchObject({ code: "23505" });
    await removeHistory(own.sql, ["900002"]);
  });

  it("take what arrives late or early around midnight, and leave out what is too far off", async () => {
    // A sensor whose clock runs two minutes fast, read just before midnight.
    expect(await poll("2026-10-01T23:59:00Z", "fast", "2026-10-02T00:01:00Z")).toMatchObject({
      latest: 1,
      history: 1,
      outsideRetention: 0,
    });
    expect(await hoursOf("fast")).toEqual(["observation_r1_d20261002_h00"]);
    // Read just after midnight, before the hour's maintenance: yesterday's last
    // hour, the new day, and an hour of yesterday that arrives late.
    const late = ["2026-10-01T19:30:00Z", "2026-10-01T23:58:00Z", "2026-10-02T00:00:00Z"];
    expect(await poll("2026-10-02T00:01:00Z", "late", ...late)).toMatchObject({
      history: 3,
      outsideRetention: 0,
    });
    expect(await hoursOf("late")).toEqual([
      "observation_r1_d20261001_h19",
      "observation_r1_d20261001_h23",
      "observation_r1_d20261002_h00",
    ]);
    // Past the look-ahead: kept as the latest reading, never a failed poll.
    expect(await poll("2026-10-01T23:59:00Z", "far", "2026-10-03T00:00:00Z")).toMatchObject({
      latest: 1,
      history: 0,
      outsideRetention: 1,
    });
  });

  it("go whole, and only once the rollup has read them, however late it runs", async () => {
    expect(await poll("2026-10-02T00:02:00Z", "rolled", "2026-10-01T23:57:00Z")).toMatchObject({
      history: 1,
    });
    // Two days on, with no rollup since: past retention, and still the only copy.
    expect((await maintain("2026-10-03T23:05:00Z")).dropped).toEqual(["observation_r1_d20260930"]);
    // The rollup's lateness leaves the day's last hour open until 06:00.
    await rollUp("2026-10-02T05:59:00Z");
    expect((await maintain("2026-10-04T00:05:00Z")).dropped).toEqual([]);
    await rollUp("2026-10-02T06:00:00Z");
    expect((await maintain("2026-10-04T00:05:00Z")).dropped).toEqual(["observation_r1_d20261001"]);
    const [left] = await own.sql<{ hours: number; rolled: number }[]>`
      SELECT (SELECT count(*)::int FROM pg_class WHERE relname LIKE 'observation_r1_d20261001%') AS hours,
             (SELECT count(*)::int FROM conditions.observation_rollup_hourly
                JOIN conditions.observation_latest l USING (series_id)
               WHERE l.subject_key = 'feature:oc:feature:nl-ndw-flow:rolled') AS rolled`;
    expect(left).toEqual({ hours: 0, rolled: 1 });
    // The day after it holds readings the rollup has not reached.
    expect((await days()).map((d) => d.name)).toEqual(
      ["20261002", "20261003", "20261004", "20261005", "20261006"].map(
        (day) => `observation_r1_d${day}`,
      ),
    );
  });

  it("are added while a poll is still writing", async () => {
    const before = (await days()).length;
    await own.sql.begin(async (writer) => {
      await writer`
        INSERT INTO conditions.observation (descriptor_id, series_id, retention_days, phenomenon_start,
          fetched_at, recorded_at, temporality, aggregation, value_num)
        VALUES (1, 900003, 1, '2026-10-04T10:00:00Z', now(), now(), 'live', 'mean', 42)`;
      const other = postgres(own.url, { max: 1, connection: { lock_timeout: 2_000 } });
      try {
        const created = await ensureObservationPartitions(other, {
          classes: retentionClasses(production),
          now: new Date("2026-10-05T00:05:00Z"),
        });
        expect(created).toEqual(["observation_r1_d20261007"]);
      } finally {
        await other.end();
      }
    });
    expect(await days()).toHaveLength(before + 1);
  });

  it("are analyzed hour by hour, each as it closes", async () => {
    const hour = (h: string) => `observation_r1_d20261004_h${h}`;
    for (const h of ["11", "12"]) {
      await own.sql.unsafe(`ALTER TABLE conditions.${hour(h)} SET (autovacuum_enabled = false)`);
    }
    await own.sql`
      INSERT INTO conditions.observation (descriptor_id, series_id, retention_days, phenomenon_start,
        fetched_at, recorded_at, temporality, aggregation, value_num)
      SELECT 1, g, 1, at::timestamptz, now(), now(), 'live', 'mean', 42
        FROM generate_series(1, 500) g,
             unnest(ARRAY['2026-10-04T11:30:00Z', '2026-10-04T12:30:00Z']) at`;
    const analyzed = await analyzeClosedObservationPartitions(own.sql, {
      now: new Date("2026-10-04T12:05:00Z"),
    });
    expect(analyzed).toContain(hour("11"));
    expect(analyzed).not.toContain(hour("12"));
    expect(analyzed.filter((name) => !/_h\d{2}$/.test(name))).toEqual([]);
    const [stats] = await own.sql`SELECT reltuples FROM pg_class WHERE relname = ${hour("11")}`;
    expect(stats).toEqual({ reltuples: 500 });
  });
});

describe("deleting whole series", () => {
  it("deletes every reading of each series, in every class, and nothing else", async () => {
    await ensureObservationPartitions(sql, { classes: retentionClasses(registry), now: NOW });
    const start = NOW.toISOString();
    // 7101 changed class twice, its readings in three classes, one of them
    // keep-everything; 7103's property keeps no history any more.
    await sql`
      INSERT INTO conditions.observation (descriptor_id, series_id, retention_days, phenomenon_start,
        fetched_at, recorded_at, temporality, aggregation, value_num)
      VALUES (1, 7101, 3, ${start}, now(), now(), 'live', 'mean', 1),
             (1, 7101, 3, ${start}::timestamptz + interval '1 minute', now(), now(), 'live', 'mean', 2),
             (1, 7101, 5, ${start}, now(), now(), 'live', 'mean', 3),
             (1, 7101, 0, ${start}, now(), now(), 'live', 'mean', 4),
             (1, 7103, 2, ${start}, now(), now(), 'live', 'mean', 5),
             (1, 7102, 3, ${start}, now(), now(), 'live', 'mean', 6)`;
    expect(await removeHistory(sql, ["7101", "7103"])).toBe(5);
    expect(
      await sql`SELECT series_id::int AS series, retention_days AS days
        FROM conditions.observation WHERE series_id IN (7101, 7102, 7103) ORDER BY 1, 2`,
    ).toEqual([{ series: 7102, days: 3 }]);
    expect(await removeHistory(sql, [])).toBe(0);
  });
});

it("rechecks an apparently empty day after a pending insert commits before the drop", async () => {
  const own = await createTestDatabase();
  try {
    await ensureObservationPartitions(own.sql, { classes: [daily(2)], now: NOW, aheadDays: 0 });
    let dropping: ReturnType<typeof dropExpiredObservationPartitions> | undefined;
    await own.sql.begin(async (tx) => {
      await tx`
        INSERT INTO conditions.observation (descriptor_id, series_id, retention_days, phenomenon_start,
          fetched_at, recorded_at, temporality, aggregation, value_num)
        VALUES (1, 7, 2, '2026-09-29T10:00:00Z', now(), now(), 'live', 'mean', 42)`;
      dropping = dropExpiredObservationPartitions(own.sql, {
        now: new Date("2026-10-02T03:00:00Z"),
        registry,
      });
      await expect
        .poll(
          async () =>
            (
              await own.sql`
        SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock'`
            ).length,
        )
        .toBe(1);
    });
    expect((await dropping)?.dropped).not.toContain("observation_r2_d20260929");
    expect(await own.sql`SELECT value_num FROM conditions.observation`).toEqual([
      { value_num: 42 },
    ]);
  } finally {
    await own.close();
  }
});

it("leaves a day to the next try where a poll is writing, and keeps the polls beside it no longer than a moment", async () => {
  const own = await createTestDatabase();
  const production = productionRegistry();
  const later = new Date("2026-10-04T03:00:00Z");
  const expired = "observation_r1_d20261001";
  const drop = () =>
    dropExpiredObservationPartitions(own.sql, { now: later, registry: production });
  const reading = (tx: postgres.ISql, series: number) => tx`
    INSERT INTO conditions.observation (descriptor_id, series_id, retention_days, phenomenon_start,
      fetched_at, recorded_at, temporality, aggregation, value_num)
    VALUES (1, ${series}, 1, ${later.toISOString()}, now(), now(), 'live', 'mean', 42)`;
  try {
    for (const now of [NOW, later]) await maintainObservationPartitions(own.sql, production, now);
    // What was due is gone; a day that is due now is put back, for a poll to be in the way of.
    await ensureObservationPartitions(own.sql, {
      classes: retentionClasses(production),
      now: new Date("2026-10-02T03:00:00Z"),
      aheadDays: 0,
    });
    await own.sql`INSERT INTO conditions.observation_rollup_progress VALUES ('hourly', ${later})
      ON CONFLICT (period) DO UPDATE SET finalized_before = excluded.finalized_before`;
    await own.sql.begin(async (poll) => {
      await reading(poll, 1);
      const began = performance.now();
      const dropping = drop();
      await new Promise((resolve) => setTimeout(resolve, 50));
      // Another poll stands behind the drop for as long as that waits, and no longer.
      await reading(own.sql, 2);
      expect(performance.now() - began).toBeLessThan(5_000);
      const { dropped, busy } = await dropping;
      expect(busy).toContain(expired);
      expect(dropped).not.toContain(expired);
    });
    expect(await overdueHistoryWork(own.sql, { registry: production, now: later })).toEqual([
      { work: "expired_readings", since: "2026-10-03T01:00:00.000Z" },
    ]);
    expect((await drop()).dropped).toContain(expired);
    expect(await overdueHistoryWork(own.sql, { registry: production, now: later })).toEqual([]);
  } finally {
    await own.close();
  }
}, 120_000);
