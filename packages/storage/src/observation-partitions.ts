import type { PropertyEntry, Registry } from "@openconditions/model";
import type postgres from "postgres";
import { isLockTimeout } from "./db-timeouts.js";

const DAY_MS = 86_400_000;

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
 * index probe. Returns the rows deleted.
 */
export async function deleteSeriesHistory(
  sql: postgres.Sql | postgres.TransactionSql,
  seriesIds: readonly string[],
): Promise<number> {
  if (seriesIds.length === 0) return 0;
  const result = await sql`
    DELETE FROM conditions.observation WHERE series_id = ANY(${seriesIds}::bigint[])`;
  return result.count;
}

/** Every retention class the registry's properties use, ascending. */
export function retentionClasses(registry: Registry): number[] {
  const classes = new Set<number>();
  for (const p of registry.properties()) {
    const days = retentionDaysOf(p);
    if (days !== undefined) classes.add(days);
  }
  return [...classes].sort((a, b) => a - b);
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
function wanted(days: number, now: number, aheadDays: number): [string, number, number][] {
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
 * Whether the partitions {@link ensureObservationPartitions} keeps around
 * `now` hold a reading of this retention class starting at `start`. A
 * writer checks this first: a reading outside is past its retention or too
 * far ahead, and one such row would fail a whole batch.
 */
export function partitionCovers(
  days: number,
  start: number,
  now: number,
  aheadDays = PARTITION_AHEAD_DAYS,
): boolean {
  const windows = wanted(days, now, aheadDays);
  const first = windows[0];
  const last = windows.at(-1);
  return first !== undefined && last !== undefined && start >= first[1] && start < last[2];
}

/**
 * {@link partitionCovers} at one `now`, each retention class's window worked
 * out once: a write checks every reading it keeps.
 */
export function partitionCoverage(now: number): (days: number, start: number) => boolean {
  const spans = new Map<number, readonly [number, number]>();
  return (days, start) => {
    let span = spans.get(days);
    if (span === undefined) {
      const windows = wanted(days, now, PARTITION_AHEAD_DAYS);
      const first = windows[0];
      const last = windows.at(-1);
      if (first === undefined || last === undefined) return false;
      span = [first[1], last[2]];
      spans.set(days, span);
    }
    return start >= span[0] && start < span[1];
  };
}

/**
 * Creates the history partitions every retention class needs: each class's
 * list partition, then its range partitions from the start of its retention
 * window to `aheadDays` ahead. Idempotent; returns the partitions it created.
 */
export async function ensureObservationPartitions(
  sql: postgres.ISql,
  opts: { classes: readonly number[]; now: Date; aheadDays?: number },
): Promise<string[]> {
  const now = opts.now.getTime();
  const aheadDays = opts.aheadDays ?? PARTITION_AHEAD_DAYS;
  const existing = new Set(await partitionNames(sql));
  const created: string[] = [];
  for (const days of opts.classes) {
    const parent = `observation_r${days}`;
    if (!existing.has(parent)) {
      await sql.unsafe(
        `CREATE TABLE conditions.${parent} PARTITION OF conditions.observation
           FOR VALUES IN (${days}) PARTITION BY RANGE (phenomenon_start)`,
      );
      created.push(parent);
    }
    for (const [name, from, to] of wanted(days, now, aheadDays + MAINTENANCE_MARGIN_DAYS)) {
      if (existing.has(name)) continue;
      await sql.unsafe(
        `CREATE TABLE conditions.${name} PARTITION OF conditions.${parent}
           FOR VALUES FROM ('${iso(from)}') TO ('${iso(to)}')`,
      );
      created.push(name);
    }
  }
  return created;
}

/**
 * Drops the daily partitions whose every reading is older than its class's
 * retention. A day of a class holding a property that rolls up stays until
 * the rollup has finalized past its end, unless it holds no reading: its
 * readings are the rollup's only input. Keep-everything partitions are never
 * dropped while a property keeps everything.
 *
 * A retention class no property declares any more goes whole, day and month
 * partitions alike, then its list partition: what it holds is history no
 * property keeps. A partition of it holding readings of a rolled-up property
 * that the rollup has not reached (a property moved to a shorter `rawDays`)
 * stays until the rollup has passed them. Returns the partitions it dropped.
 */
export async function dropExpiredObservationPartitions(
  sql: postgres.ISql,
  opts: { now: Date; registry: Registry },
): Promise<string[]> {
  const now = opts.now.getTime();
  const classes = new Set(retentionClasses(opts.registry));
  const rolledUp = new Map<number, Set<string>>();
  const rolledUpProperties = new Map<string, string[]>();
  for (const p of opts.registry.properties()) {
    const days = retentionDaysOf(p);
    const period = p.retention?.rollup?.period;
    if (days === undefined || period === undefined) continue;
    rolledUp.set(days, (rolledUp.get(days) ?? new Set()).add(period));
    rolledUpProperties.set(period, [...(rolledUpProperties.get(period) ?? []), p.code]);
  }
  const progress = await sql<{ period: string; finalized_before: Date }[]>`
    SELECT period, finalized_before FROM conditions.observation_rollup_progress`;
  const frontiers = new Map(progress.map((r) => [r.period, r.finalized_before.getTime()]));
  const awaitsRollup = async (name: string, end: number) => {
    for (const [period, properties] of rolledUpProperties) {
      const frontier = frontiers.get(period) ?? 0;
      if (end <= frontier) continue;
      const [held] = await sql.unsafe<{ any: boolean }[]>(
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
  const names = await partitionNames(sql);
  for (const name of names) {
    const day = /^observation_r(\d+)_d(\d{4})(\d{2})(\d{2})$/.exec(name);
    const month = /^observation_r(\d+)_m(\d{4})(\d{2})$/.exec(name);
    const m = day ?? month;
    if (m === null) continue;
    const days = Number(m[1]);
    const end =
      day !== null
        ? Date.UTC(Number(m[2]), Number(m[3]) - 1, Number(m[4])) + DAY_MS
        : Date.UTC(Number(m[2]), Number(m[3]), 1);
    if (!classes.has(days)) {
      if (await awaitsRollup(name, end)) continue;
    } else {
      if (day === null || days === 0 || end > now - days * DAY_MS - DROP_SLACK_MS) continue;
      const pending = [...(rolledUp.get(days) ?? [])].some((p) => (frontiers.get(p) ?? 0) < end);
      if (pending) {
        const [held] = await sql.unsafe<{ any: boolean }[]>(
          `SELECT EXISTS (SELECT 1 FROM conditions.${name}) AS any`,
        );
        if (held?.any) continue;
      }
    }
    await sql.unsafe(`DROP TABLE conditions.${name}`);
    dropped.push(name);
  }
  const remaining = new Set(await partitionNames(sql));
  for (const name of names) {
    const parent = /^observation_r(\d+)$/.exec(name);
    if (parent === null || classes.has(Number(parent[1]))) continue;
    const prefix = `${name}_`;
    if ([...remaining].some((n) => n.startsWith(prefix))) continue;
    await sql.unsafe(`DROP TABLE conditions.${name}`);
    dropped.push(name);
  }
  return dropped;
}

/** The session advisory lock a partition run holds, so two services never create or drop one at once. */
const PARTITION_LOCK = "conditions.observation partitions";

/**
 * Creates the history partitions the registry's retention classes need
 * around `now` ({@link ensureObservationPartitions}) and drops those past
 * retention ({@link dropExpiredObservationPartitions}). The ingest service
 * runs it, and so does a federation service that lands peers' readings, so
 * it holds a session advisory lock on a connection of its own: a second run
 * waits for the first and then finds its partitions there, where both would
 * otherwise try to create the same table. The wait is bounded by the pool's
 * `lock_timeout`, as the DDL's own lock waits are.
 */
export async function maintainObservationPartitions(
  sql: postgres.Sql,
  registry: Registry,
  now: Date,
): Promise<{ created: string[]; dropped: string[] }> {
  const reserved = await sql.reserve();
  try {
    await reserved`SELECT pg_advisory_lock(hashtext(${PARTITION_LOCK}))`;
    try {
      const created = await ensureObservationPartitions(reserved, {
        classes: retentionClasses(registry),
        now,
      });
      const dropped = await dropExpiredObservationPartitions(reserved, { now, registry });
      return { created, dropped };
    } finally {
      await reserved`SELECT pg_advisory_unlock(hashtext(${PARTITION_LOCK}))`;
    }
  } finally {
    reserved.release();
  }
}

/**
 * The end of the range a day or month partition holds, or undefined for a
 * list partition.
 */
function partitionEnd(name: string): number | undefined {
  const day = /^observation_r\d+_d(\d{4})(\d{2})(\d{2})$/.exec(name);
  if (day !== null) return Date.UTC(Number(day[1]), Number(day[2]) - 1, Number(day[3])) + DAY_MS;
  const month = /^observation_r\d+_m(\d{4})(\d{2})$/.exec(name);
  if (month !== null) return Date.UTC(Number(month[1]), Number(month[2]), 1);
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
 * is left to the next run. Returns the partitions it analyzed.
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
      FROM pg_stat_user_tables s
     WHERE s.schemaname = 'conditions' AND s.relname = ANY(${await partitionNames(sql)})`;
  const analyzed: string[] = [];
  for (const row of rows) {
    const end = partitionEnd(row.name);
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
