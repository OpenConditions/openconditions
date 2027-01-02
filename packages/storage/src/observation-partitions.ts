import type { PropertyEntry, Registry } from "@openconditions/model";
import type postgres from "postgres";
import { isLockTimeout } from "./db-timeouts.js";
import type { RemovalTx } from "./derivations.js";
import { type Admission, joinHistory, rollupFrontiers } from "./rollup-progress.js";

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

/**
 * How many days of raw readings a property keeps: its registry `rawDays`, or
 * 0 for a property that keeps every reading. Undefined for a property that
 * keeps no history at all (`latestOnly`).
 */
export function retentionDaysOf(entry: Pick<PropertyEntry, "retention">): number | undefined {
  if (entry.retention?.latestOnly) return undefined;
  return entry.retention?.rawDays ?? 0;
}

/**
 * Deletes every reading of whole series that are gone, in every retention
 * class: a reading stays in the class it was written under, so a series
 * whose class changed, or whose property keeps no history any more, may hold
 * readings in several, and those of the keep-everything class would never be
 * dropped. The primary key leads with the series, so each partition is one
 * index probe, and with them their hourly and daily summaries. No derivation
 * runs beside it: a summary of what it deletes would come after. Returns the
 * rows deleted.
 */
export async function deleteSeriesHistory(
  tx: RemovalTx,
  seriesIds: readonly string[],
): Promise<number> {
  if (seriesIds.length === 0) return 0;
  const ids = seriesIds as string[];
  const samples = await tx`
    DELETE FROM conditions.observation WHERE series_id = ANY(${ids}::bigint[])`;
  await tx`DELETE FROM conditions.observation_descriptor WHERE series_id = ANY(${ids}::bigint[])`;
  const hourly = await tx`
    DELETE FROM conditions.observation_rollup_hourly WHERE series_id = ANY(${ids}::bigint[])`;
  const daily = await tx`
    DELETE FROM conditions.observation_rollup_daily WHERE series_id = ANY(${ids}::bigint[])`;
  return samples.count + hourly.count + daily.count;
}

/** The readings a class of properties keeps, and how their partitions are cut. */
export interface RetentionClass {
  /** Days of raw readings kept; 0 for every reading, in a partition per month. */
  days: number;
  /**
   * Its days are cut into hours. Many series each read many times an hour
   * land their rows all over the primary key of the partition being written,
   * and every checkpoint writes each page they touch anew: an hour's index is
   * small enough to be touched whole, and is left alone once the hour is over.
   */
  hourly: boolean;
}

/**
 * Every retention class the registry's properties use, ascending. A class is
 * cut hourly when one of its properties rolls its hours up into histograms,
 * which is only worth keeping of a dense measurement.
 */
export function retentionClasses(registry: Registry): RetentionClass[] {
  const classes = new Map<number, boolean>();
  for (const p of registry.properties()) {
    const days = retentionDaysOf(p);
    if (days === undefined) continue;
    const rollup = p.retention?.rollup;
    const dense = days > 0 && rollup !== undefined && "histogram" in rollup;
    classes.set(days, dense || classes.get(days) === true);
  }
  return [...classes].map(([days, hourly]) => ({ days, hourly })).sort((a, b) => a.days - b.days);
}

const dayStart = (t: number) => Math.floor(t / DAY_MS) * DAY_MS;
const ymd = (t: number) => new Date(t).toISOString().slice(0, 10).replaceAll("-", "");
const monthStart = (t: number) => {
  const d = new Date(t);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1);
};
const nextMonth = (t: number) => {
  const d = new Date(t);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1);
};
const iso = (t: number) => new Date(t).toISOString();

/** The partitions one retention class needs around `now`: [name, from, to) in ms. */
function wanted({ days }: RetentionClass, now: number, aheadDays: number) {
  const out: [string, number, number][] = [];
  if (days === 0) {
    // Keep-everything series are sparse: one partition per month, from the
    // previous month (late readings) to the month the look-ahead reaches.
    for (let m = monthStart(monthStart(now) - 1); m <= now + aheadDays * DAY_MS; m = nextMonth(m)) {
      out.push([`observation_r0_m${ymd(m).slice(0, 6)}`, m, nextMonth(m)]);
    }
    return out;
  }
  for (let d = dayStart(now) - days * DAY_MS; d <= now + aheadDays * DAY_MS; d += DAY_MS) {
    out.push([`observation_r${days}_d${ymd(d)}`, d, d + DAY_MS]);
  }
  return out;
}

/** How far ahead history partitions exist: forecasts and next-day prices start in the future. */
export const PARTITION_AHEAD_DAYS = 16;

/**
 * How far ahead an hourly class has partitions, each day 24 of them. What it
 * keeps is measured, not forecast: only a clock that runs fast puts a reading
 * in the future, and a reading further ahead than this is kept as the latest
 * and left out of the history.
 */
export const DENSE_PARTITION_AHEAD_DAYS = 1;

const aheadOf = (cls: RetentionClass) =>
  cls.hourly ? DENSE_PARTITION_AHEAD_DAYS : PARTITION_AHEAD_DAYS;

/**
 * Maintenance keeps a day more on each side than a writer counts on: it runs
 * hourly, so a write can come up to an hour after the last run (and an hour
 * later still if a run is skipped), when the writer's window has already moved.
 */
const MAINTENANCE_MARGIN_DAYS = 1;

/**
 * How long past its class's retention a day partition stays. A writer's
 * window only moves forward; the slack covers a poll whose clock started
 * before a maintenance run that drops the day its oldest readings fall in.
 * Retention means what it says: a day is kept rawDays, not a day more.
 */
const DROP_SLACK_MS = 60 * 60 * 1000;

/**
 * Lets a poll keep history of a rolled-up property, or throws where the rollup is
 * so far behind that more would only add to what it has to catch up with. What it
 * returns holds for the whole transaction ({@link joinHistory}): pass it on as `held`.
 */
export async function admitHistory(
  tx: postgres.TransactionSql,
  period: string,
  days: number | undefined,
  now: number,
  held?: ReadonlyMap<string, Admission>,
): Promise<ReadonlyMap<string, Admission>> {
  held ??= await joinHistory(tx);
  if (days) {
    // At the first day we should have dropped, stop adding to the backlog.
    // Before the first closure only test for data in those expired partitions.
    const before = dayStart(now - DROP_SLACK_MS) - days * DAY_MS;
    const frontier = held.get(period)?.finalized;
    // Plan this probe with its actual cutoff. A generic plan opens every
    // hourly partition, logging catalog page images after a checkpoint even
    // when no partition can contain a reading this old.
    const blocked =
      frontier === undefined
        ? (
            await tx.unsafe(
              `SELECT 1 FROM conditions.observation
                WHERE retention_days = $1 AND phenomenon_start < $2 LIMIT 1`,
              [days, new Date(before)],
              { prepare: false },
            )
          ).length > 0
        : frontier < before;
    if (blocked) {
      throw new Error(
        `${period} rollup has not closed through ${iso(before)}; resume history after catch-up`,
      );
    }
  }
  return held;
}

/** The instants [from, to) a class's partitions around `now` hold. */
function windowOf(cls: RetentionClass, now: number, aheadDays: number) {
  const windows = wanted(cls, now, aheadDays);
  const first = windows[0];
  const last = windows.at(-1);
  if (first === undefined || last === undefined) throw new RangeError("a class has partitions");
  return [first[1], last[2]] as const;
}

/**
 * Whether the partitions {@link ensureObservationPartitions} keeps around
 * `now` hold a reading of this retention class starting at `start`. A
 * writer checks this first: a reading outside is past its retention or too
 * far ahead, and one such row would fail a whole batch.
 */
export function partitionCovers(
  cls: RetentionClass,
  start: number,
  now: number,
  aheadDays = aheadOf(cls),
): boolean {
  const [from, to] = windowOf(cls, now, aheadDays);
  return start >= from && start < to;
}

/**
 * {@link partitionCovers} at one `now` for the registry's classes, named by
 * their days, each class's window worked out once: a write checks every
 * reading it keeps.
 */
export function partitionCoverage(
  registry: Registry,
  now: number,
): (days: number, start: number) => boolean {
  const spans = new Map(
    retentionClasses(registry).map((cls) => [cls.days, windowOf(cls, now, aheadOf(cls))]),
  );
  return (days, start) => {
    const span = spans.get(days);
    return span !== undefined && start >= span[0] && start < span[1];
  };
}

/**
 * Creates the history partitions every retention class needs: each class's
 * list partition, then its range partitions from the start of its retention
 * window to its look-ahead, `aheadDays` when given. A day of an hourly class
 * comes with its 24 hours. Each partition is a transaction of its own, which
 * waits for another service that makes or drops one and then looks again whether
 * it is missing. Idempotent; returns the list and range partitions it created.
 */
export async function ensureObservationPartitions(
  sql: postgres.Sql,
  opts: { classes: readonly RetentionClass[]; now: Date; aheadDays?: number },
): Promise<string[]> {
  const now = opts.now.getTime();
  const existing = new Set(await partitionNames(sql));
  const created: string[] = [];
  for (const cls of opts.classes) {
    const parent = `observation_r${cls.days}`;
    if (!existing.has(parent)) {
      const added = await inTurn(
        sql,
        parent,
        false,
        `CREATE TABLE conditions.${parent} PARTITION OF conditions.observation
           FOR VALUES IN (${cls.days}) PARTITION BY RANGE (phenomenon_start)`,
      );
      if (added) created.push(parent);
    }
    const aheadDays = opts.aheadDays ?? aheadOf(cls);
    for (const [name, from, to] of wanted(cls, now, aheadDays + MAINTENANCE_MARGIN_DAYS)) {
      if (existing.has(name)) continue;
      const added = rangePartition(parent, name, from, to, cls.hourly);
      if (await inTurn(sql, name, false, added)) created.push(name);
    }
  }
  return created;
}

/** The advisory lock of partition DDL, so two services never create or drop one at once. */
const PARTITION_LOCK = "conditions.observation partitions";

/**
 * How long dropping a partition waits for the polls writing beside it. Every poll
 * that begins meanwhile waits behind it, so it is asked again soon rather than
 * let wait.
 */
const DROP_WAIT = "250ms";

/**
 * Runs the DDL of one partition in a transaction under {@link PARTITION_LOCK},
 * if the table still exists or is still missing, as the caller found it
 * (`stands`). The wait for the lock is bounded by `wait`, or by the pool's
 * `lock_timeout`, as the DDL's own lock waits are.
 */
const inTurn = (
  sql: postgres.Sql,
  name: string,
  stands: boolean,
  ddl: string,
  {
    wait,
    protectedRows,
  }: {
    wait?: string;
    protectedRows?: ((tx: postgres.TransactionSql) => Promise<boolean>) | undefined;
  } = {},
): Promise<boolean> =>
  sql.begin(async (tx) => {
    if (wait !== undefined) await tx.unsafe(`SET LOCAL lock_timeout = '${wait}'`);
    await tx`SELECT pg_advisory_xact_lock(hashtext(${PARTITION_LOCK}))`;
    const [now] = await tx<{ stands: boolean }[]>`
      SELECT to_regclass(${`conditions.${name}`}) IS NOT NULL AS stands`;
    if (now?.stands !== stands) return false;
    if (protectedRows) {
      // Wait out writers to this day before deciding it is empty. Keep new
      // inserts out until the drop commits. Other days remain writable.
      await tx.unsafe(`LOCK TABLE conditions.${name} IN SHARE MODE`);
      if (await protectedRows(tx)) return false;
    }
    await tx.unsafe(ddl);
    return true;
  }) as Promise<boolean>;

const bounds = (from: number, to: number) => `FOR VALUES FROM ('${iso(from)}') TO ('${iso(to)}')`;

/**
 * The statements that add a range partition, in one transaction: it is
 * built apart, its hours with it, and then attached. Attaching an empty table
 * does not wait for the class's writers, as creating it in place would, and
 * no reader or writer ever meets a day without its hours.
 */
function rangePartition(parent: string, name: string, from: number, to: number, hourly: boolean) {
  const hours = [];
  for (let h = from; hourly && h < to; h += HOUR_MS) {
    const hour = String((h - from) / HOUR_MS).padStart(2, "0");
    hours.push(
      `CREATE TABLE conditions.${name}_h${hour} PARTITION OF conditions.${name}
         ${bounds(h, h + HOUR_MS)};`,
    );
  }
  return `CREATE TABLE conditions.${name}
      (LIKE conditions.observation INCLUDING DEFAULTS INCLUDING CONSTRAINTS)
      ${hourly ? "PARTITION BY RANGE (phenomenon_start)" : ""};
    ${hours.join("\n")}
    ALTER TABLE conditions.${parent} ATTACH PARTITION conditions.${name} ${bounds(from, to)};`;
}

/**
 * Drops the daily partitions whose every reading is older than its class's
 * retention, a day cut into hours with all of them. A day of a class holding
 * a property that rolls up stays until the rollup has finalized past its end,
 * unless it holds no reading: its readings are the rollup's only input.
 * Keep-everything partitions are never dropped while a property keeps
 * everything.
 *
 * A retention class no property declares any more goes whole, day and month
 * partitions alike, then its list partition: what it holds is history no
 * property keeps. A partition of it holding readings of a rolled-up property
 * that the rollup has not reached (a property moved to a shorter `rawDays`)
 * stays until the rollup has passed them. Returns the partitions it dropped,
 * and those a poll writing just then kept it from: no poll is kept waiting for
 * longer than a moment, so ask again soon.
 */
export async function dropExpiredObservationPartitions(
  sql: postgres.Sql,
  opts: { now: Date; registry: Registry },
): Promise<{ dropped: string[]; busy: string[] }> {
  const now = opts.now.getTime();
  const classes = new Set(retentionClasses(opts.registry).map((cls) => cls.days));
  const rolledUp = new Map<number, Set<string>>();
  const rolledUpProperties = new Map<string, string[]>();
  for (const p of opts.registry.properties()) {
    const days = retentionDaysOf(p);
    const period = p.retention?.rollup?.period;
    if (days === undefined || period === undefined) continue;
    rolledUp.set(days, (rolledUp.get(days) ?? new Set()).add(period));
    rolledUpProperties.set(period, [...(rolledUpProperties.get(period) ?? []), p.code]);
  }
  const frontiers = await rollupFrontiers(sql);
  const awaitsRollup = async (tx: postgres.TransactionSql, name: string, end: number) => {
    for (const [period, properties] of rolledUpProperties) {
      const frontier = frontiers.get(period) ?? 0;
      if (end <= frontier) continue;
      const [held] = await tx.unsafe<{ any: boolean }[]>(
        `SELECT EXISTS (
           SELECT 1 FROM conditions.${name} o
             JOIN conditions.observation_latest l ON l.series_id = o.series_id
            WHERE o.phenomenon_start >= $1 AND l.property = ANY($2::text[])) AS any`,
        [new Date(frontier).toISOString(), properties],
      );
      if (held?.any) return true;
    }
    return false;
  };
  const dropped: string[] = [];
  const busy: string[] = [];
  const drop = async (
    name: string,
    protectedRows?: (tx: postgres.TransactionSql) => Promise<boolean>,
  ) => {
    const ddl = `DROP TABLE conditions.${name}`;
    try {
      const gone = await inTurn(sql, name, true, ddl, { wait: DROP_WAIT, protectedRows });
      if (gone) dropped.push(name);
    } catch (err) {
      if (!isLockTimeout(err)) throw err;
      busy.push(name);
    }
  };
  const names = await partitionNames(sql);
  for (const name of names) {
    const range = partitionRange(name);
    // An hour goes with its day.
    if (range === undefined || range.unit === "hour") continue;
    const { days, end, unit } = range;
    let protectedRows: ((tx: postgres.TransactionSql) => Promise<boolean>) | undefined;
    if (!classes.has(days)) {
      protectedRows = (tx) => awaitsRollup(tx, name, end);
    } else {
      if (unit !== "day" || days === 0 || end > now - days * DAY_MS - DROP_SLACK_MS) continue;
      const pending = [...(rolledUp.get(days) ?? [])].some((p) => (frontiers.get(p) ?? 0) < end);
      if (pending) {
        protectedRows = async (tx) =>
          (await tx.unsafe(`SELECT 1 FROM conditions.${name} LIMIT 1`)).length > 0;
      }
    }
    await drop(name, protectedRows);
  }
  const remaining = new Set(await partitionNames(sql));
  for (const name of names) {
    const parent = /^observation_r(\d+)$/.exec(name);
    if (parent === null || classes.has(Number(parent[1]))) continue;
    const prefix = `${name}_`;
    if ([...remaining].some((n) => n.startsWith(prefix))) continue;
    await drop(name);
  }
  return { dropped, busy };
}

/**
 * Creates the history partitions the registry's retention classes need
 * around `now` ({@link ensureObservationPartitions}) and drops those past
 * retention ({@link dropExpiredObservationPartitions}). The ingest service
 * runs it, and so does a federation service that lands peers' readings: each
 * partition is made or dropped by one of them, and the other finds it so.
 */
export async function maintainObservationPartitions(
  sql: postgres.Sql,
  registry: Registry,
  now: Date,
): Promise<{ created: string[]; dropped: string[]; busy: string[] }> {
  const created = await ensureObservationPartitions(sql, {
    classes: retentionClasses(registry),
    now,
  });
  return { created, ...(await dropExpiredObservationPartitions(sql, { now, registry })) };
}

/** Hours a partition may outstay its day without a word: the job that drops it runs every hour. */
const DROP_GRACE_MS = 2 * HOUR_MS;

/**
 * The day partitions of rolled-up classes that should have gone two hours ago, each
 * with the instant it should have. Nothing in them is served any more, but it takes
 * room, and its publisher may not allow it to be kept.
 */
export async function overduePartitions(
  sql: postgres.Sql,
  opts: { now: Date; registry: Registry },
): Promise<{ name: string; since: number }[]> {
  const classes = new Set(retentionClasses(opts.registry).map((cls) => cls.days));
  return (await partitionNames(sql)).flatMap((name) => {
    const range = partitionRange(name);
    if (range?.unit !== "day" || range.days === 0 || !classes.has(range.days)) return [];
    const since = range.end + range.days * DAY_MS + DROP_SLACK_MS;
    return since + DROP_GRACE_MS <= opts.now.getTime() ? [{ name, since }] : [];
  });
}

/**
 * When the oldest day or hour of readings in `retentionDays` that holds any begins;
 * undefined while none does. It looks at one row of each, however many there are.
 */
export async function oldestHistory(
  sql: postgres.Sql,
  retentionDays: ReadonlySet<number>,
): Promise<number | undefined> {
  const names = await partitionNames(sql);
  const oldest = names
    .flatMap((name) => {
      const range = partitionRange(name);
      if (range === undefined || range.unit === "month" || !retentionDays.has(range.days))
        return [];
      // A day that is cut into hours is known by them.
      if (names.some((other) => other.startsWith(`${name}_h`))) return [];
      return [{ name, start: range.end - (range.unit === "hour" ? HOUR_MS : DAY_MS) }];
    })
    .sort((a, b) => a.start - b.start);
  for (const { name, start } of oldest) {
    if ((await sql.unsafe(`SELECT 1 FROM conditions.${name} LIMIT 1`)).length > 0) return start;
  }
  return undefined;
}

/** What a range partition's name says. List parents never name a range. */
function partitionRange(
  name: string,
): { days: number; unit: "hour" | "day" | "month"; end: number } | undefined {
  const day = /^observation_r(\d+)_d(\d{4})(\d{2})(\d{2})(?:_h(\d{2}))?$/.exec(name);
  if (day !== null) {
    const days = Number(day[1]);
    const start = Date.UTC(Number(day[2]), Number(day[3]) - 1, Number(day[4]));
    return day[5] === undefined
      ? { days, unit: "day", end: start + DAY_MS }
      : { days, unit: "hour", end: start + (Number(day[5]) + 1) * HOUR_MS };
  }
  const month = /^observation_r(\d+)_m(\d{4})(\d{2})$/.exec(name);
  if (month !== null)
    return {
      days: Number(month[1]),
      unit: "month",
      end: Date.UTC(Number(month[2]), Number(month[3]), 1),
    };
  return undefined;
}

/**
 * Analyzes each partition whose range has ended since it was last analyzed
 * and that changed since. Autovacuum analyzes a partition once a tenth of it
 * has changed, so the readings of a day's last hours, written after its last
 * analysis, are left out of its statistics for good: an hour of them looked
 * like a single row, and the hourly rollup of it was planned as a nested
 * loop that ran past its timeout. A closed partition changes little more, so
 * one analysis covers it. A partition whose lock is held, by a vacuum of it,
 * is left to the next run. A day cut into hours is analyzed hour by hour: it
 * holds no row itself, and the rollup reads one hour at a time. Returns the
 * partitions it analyzed.
 */
export async function analyzeClosedObservationPartitions(
  sql: postgres.Sql,
  opts: { now: Date },
): Promise<string[]> {
  const now = opts.now.getTime();
  const rows = await sql<
    { name: string; analyzed: Date | null; changed: string | number | bigint }[]
  >`
    SELECT s.relname AS name, GREATEST(s.last_analyze, s.last_autoanalyze) AS analyzed,
           s.n_mod_since_analyze AS changed
      FROM pg_stat_user_tables s JOIN pg_class c ON c.oid = s.relid AND c.relkind = 'r'
     WHERE s.schemaname = 'conditions' AND s.relname = ANY(${await partitionNames(sql)})`;
  const analyzed: string[] = [];
  for (const row of rows) {
    const end = partitionRange(row.name)?.end;
    if (end === undefined || end > now) continue;
    if (row.analyzed !== null && (row.analyzed.getTime() >= end || Number(row.changed) === 0)) {
      continue;
    }
    try {
      await sql.unsafe(`ANALYZE conditions.${row.name}`);
      analyzed.push(row.name);
    } catch (err) {
      if (!isLockTimeout(err)) throw err;
    }
  }
  return analyzed;
}

/** Every partition below `conditions.observation`, at any depth. */
async function partitionNames(sql: postgres.ISql): Promise<string[]> {
  const rows = await sql<{ name: string }[]>`
    WITH RECURSIVE tree AS (
      SELECT inhrelid FROM pg_inherits WHERE inhparent = 'conditions.observation'::regclass
      UNION ALL
      SELECT i.inhrelid FROM pg_inherits i JOIN tree t ON i.inhparent = t.inhrelid
    )
    SELECT c.relname AS name FROM tree JOIN pg_class c ON c.oid = tree.inhrelid
    ORDER BY c.relname`;
  return rows.map((r) => r.name);
}
