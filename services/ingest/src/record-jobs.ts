import { coreLog } from "@openconditions/core/server";
import type { Registry } from "@openconditions/model";
import {
  analyzeClosedObservationPartitions,
  isLockTimeout,
  maintainObservationPartitions,
  pruneObservationMetadata,
  pruneOutbox,
  pruneRevisions,
  pruneRollups,
  refreshFlippedFusions,
  rollupObservations,
  rollupRetentionDaysFromEnv,
  sweepRecords,
} from "@openconditions/storage";
import { Cron } from "croner";
import type postgres from "postgres";
import type { WorkAuthority } from "./authority/lease.js";
import { underRole } from "./authority/role-sql.js";
import type { StorageGuard } from "./capacity/guard.js";
import { rawArchiveOptionsFromEnv } from "./raw/archive.js";
import { evictionPolicyFromEnv, evictRawPayloads } from "./raw/evict.js";
import { purgeForbiddenRaw } from "./raw/purge.js";
import { singleFlight } from "./single-flight.js";

/** How often expired and orphaned records are tombstoned, old tombstones purged and old revisions pruned. */
const RECORD_SWEEP_CRON = "*/5 * * * *";
/** Every five minutes fusions follow the sources that lapsed or came back. */
const FUSION_FLIP_CRON = "2-59/5 * * * *";
/** History partitions are created ahead and dropped behind every hour, and the hours that ended are summarised. */
const HISTORY_CRON = "5 * * * *";
/** The daily rollups run once the night's lateness has passed. */
const DAILY_ROLLUP_CRON = "45 6 * * *";
/** Events past every window a subscriber may read are pruned once a day. */
const EVENT_PRUNE_CRON = "25 4 * * *";
/** Raw payloads are evicted by their tiers and the cap every 15 minutes. */
const RAW_EVICTION_CRON = "*/15 * * * *";
/** A feed record outlives its source's last success by this much where no poll said how long its polls carry it. */
export const ORPHAN_MAX_AGE_SEC = 3600;

export interface RecordJobsOptions {
  registry: Registry;
  instanceId: string;
  /**
   * The role the jobs run under. The primary runs those one process of a
   * deployment runs: partitions, rollups, the sweep and the fusion refresh;
   * every process looks after the raw payloads in its own archive directory. None
   * begins once the role is in doubt, nor commits anything once it is lost.
   */
  authority: WorkAuthority;
  /** Tells when polls are held since the hourly summaries are behind. */
  guard?: Pick<StorageGuard, "onLook" | "holds">;
  env?: NodeJS.ProcessEnv;
  now?: () => Date;
}

/**
 * Days the history API looks back (default 7): a record's revisions older
 * than that are pruned, its latest kept, and a record tombstoned longer ago
 * is purged.
 */
export function historyDaysFromEnv(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env["OPENCONDITIONS_HISTORY_DAYS"];
  const days = raw == null || raw === "" ? Number.NaN : Number(raw);
  return Number.isInteger(days) && days > 0 ? days : 7;
}

/** Shares the federation partition lock. Boot waits for partitions before writes start. */
export const maintainPartitions = maintainObservationPartitions;

/** How often boot tries the partitions while a lock they need is held. */
const BOOT_PARTITION_ATTEMPTS = 5;

/**
 * {@link maintainPartitions} at boot, which must succeed. Partition DDL needs
 * a lock every write to the history holds, and the maintenance pool waits
 * only seconds for it, so a write still running (another service's) is
 * waited out a few times, a little longer each time.
 */
export async function maintainPartitionsAtBoot(
  sql: postgres.Sql,
  registry: Registry,
  now: () => Date,
  pause: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      await maintainPartitions(sql, registry, now());
      return;
    } catch (err) {
      if (!isLockTimeout(err) || attempt === BOOT_PARTITION_ATTEMPTS) throw err;
      coreLog.warn(`[records] partitions: a lock is held, trying again (${attempt})`);
      await pause(2_000 * attempt);
    }
  }
}

/**
 * One partition run; false when something is left that a poll writing just then
 * kept it from. Partitions exist days ahead of any write. Then the partitions that
 * closed are analyzed, before the rollup reads them.
 */
export async function maintainPartitionsHourly(
  sql: postgres.Sql,
  registry: Registry,
  now: Date,
): Promise<boolean> {
  let through = true;
  try {
    const { created, dropped, busy } = await maintainPartitions(sql, registry, now);
    if (created.length + dropped.length > 0) {
      coreLog.info(`[records] partitions +${created.length} -${dropped.length}`);
    }
    through = busy.length === 0;
  } catch (err) {
    if (!isLockTimeout(err)) throw err;
    through = false;
  }
  const analyzed = await analyzeClosedObservationPartitions(sql, { now });
  if (analyzed.length > 0) coreLog.info(`[records] analyzed ${analyzed.join(", ")}`);
  return through;
}

/**
 * How long until a job that met a poll in its way tries again, drawn anew each
 * time: polls come back at a fixed second, and a fixed rest could meet each of them.
 */
const againIn = () => 13_000 + Math.random() * 10_000;

/**
 * Runs `attempt` until it gets through or `signal` ends it. Between two tries it
 * holds nothing: no connection, no lock and no place in a line.
 */
export async function untilThrough(
  name: string,
  attempt: () => Promise<boolean>,
  signal: AbortSignal,
): Promise<void> {
  for (let tries = 1; !signal.aborted; tries++) {
    if (await attempt()) {
      if (tries > 1) coreLog.info(`${name} got through at try ${tries}`);
      return;
    }
    if (tries === 1) coreLog.info(`${name}: a poll is writing, trying again soon`);
    await new Promise<void>((resume) => {
      const timer = setTimeout(done, againIn());
      timer.unref();
      signal.addEventListener("abort", done);
      function done() {
        clearTimeout(timer);
        signal.removeEventListener("abort", done);
        resume();
      }
    });
  }
}

/**
 * Starts the scheduled jobs that keep the record tables in shape: the
 * fusion refresh on the writers' pool, the rest on the maintenance pool;
 * a process that is not the primary starts only the raw eviction. Returns a
 * function that stops them.
 */
export function startRecordJobs(
  writerSql: postgres.Sql,
  maintenancePool: postgres.Sql,
  opts: RecordJobsOptions,
): () => void {
  const sql = underRole(writerSql, opts.authority);
  const maintenanceSql = underRole(maintenancePool, opts.authority);
  const env = opts.env ?? process.env;
  const now = opts.now ?? (() => new Date());
  const historyDays = historyDaysFromEnv(env);
  const jobs: Cron[] = [];
  const every = (expression: string, job: () => Promise<void>) =>
    new Cron(expression, { catch: true }, () => (opts.authority.assured ? job() : undefined));

  const { dir } = rawArchiveOptionsFromEnv(env);
  const { authority } = opts;
  const { role } = authority.owner;
  if (role === "operator") throw new Error("a command runs no jobs of a process");
  const purge = singleFlight("[records] raw purge", async () => {
    const { removed, pending } = await purgeForbiddenRaw(maintenanceSql, { dir, role, now: now() });
    for (const [source, n] of removed) {
      coreLog.info(`[records] deleted ${n} raw payload(s) of ${source}, which may keep none`);
    }
    const elsewhere = pending.filter((p) => p.role !== role);
    if (role === "primary" && elsewhere.length > 0) {
      const volumes = elsewhere.map((p) => `${p.sourceId} (${p.role})`).join(", ");
      coreLog.warn(`[records] raw files still to be deleted on another volume: ${volumes}`);
    }
  });
  jobs.push(every(RAW_EVICTION_CRON, purge));
  const evict = singleFlight("[records] raw eviction", async () => {
    const result = await evictRawPayloads(maintenanceSql, {
      dir,
      policy: evictionPolicyFromEnv(now(), env),
      historyDays,
    });
    if (result.evict.length + result.purged > 0) {
      coreLog.info(
        `[records] raw eviction: ${result.evict.length} evicted, ${result.purged} purged (rung ${result.rung})`,
      );
    }
  });
  jobs.push(every(RAW_EVICTION_CRON, evict));
  const stopped = new AbortController();
  let stopLooking: (() => void) | undefined;
  const stop = () => {
    stopped.abort();
    for (const job of jobs) job.stop();
    stopLooking?.();
  };
  /** A run that finds a poll in its way looks again soon, for as long as the role is held. */
  const through = (name: string, attempt: () => Promise<boolean>) =>
    singleFlight(name, () =>
      untilThrough(name, async () => !authority.assured || (await attempt()), stopped.signal),
    );
  if (role !== "primary") return stop;

  /** Summarises what is over; false when a poll still writes to it. */
  const rollUp = async (period: "hourly" | "daily", at: Date): Promise<boolean> => {
    const { rows, waiting } = await rollupObservations(maintenanceSql, {
      registry: opts.registry,
      period,
      now: at,
    });
    if (rows > 0) coreLog.info(`[records] ${period} rollup wrote ${rows} row(s)`);
    return waiting !== true;
  };

  // The partitions come first: an hour is only opened again where its day is there to write to.
  const history = through("[records] history", async () => {
    const at = now();
    let partitioned = false;
    let summarised = false;
    try {
      partitioned = await maintainPartitionsHourly(maintenanceSql, opts.registry, at);
    } finally {
      summarised = await rollUp("hourly", at);
    }
    return partitioned && summarised;
  });
  jobs.push(every(HISTORY_CRON, history));
  // A stop, or a clock that was wrong, can leave more behind than the polls may add to.
  // They ask for a run once: where that does not help, the next one is the cron's.
  void history();
  let behind = false;
  stopLooking = opts.guard?.onLook(() => {
    const before = behind;
    behind = opts.guard?.holds("bulk")?.reason === "rollups";
    if (behind && !before) void history();
  });

  const rollupDays = rollupRetentionDaysFromEnv(env);
  const daily = through("[records] daily rollup", async () => {
    const at = now();
    if (!(await rollUp("daily", at))) return false;
    const pruned = await pruneRollups(maintenanceSql, {
      now: at,
      hourlyDays: rollupDays.hourly,
      dailyDays: rollupDays.daily,
      registry: opts.registry,
    });
    if (pruned.retired > 0) {
      coreLog.info(
        `[records] pruned ${pruned.retired} rollup(s) of properties no longer rolled up`,
      );
    }
    return true;
  });
  jobs.push(every(DAILY_ROLLUP_CRON, daily));

  const events = singleFlight("[records] event retention", async () => {
    const { deleted, floorIso } = await pruneOutbox(maintenanceSql, { now: now().toISOString() });
    if (deleted > 0) coreLog.info(`[records] pruned ${deleted} event(s) older than ${floorIso}`);
  });
  jobs.push(every(EVENT_PRUNE_CRON, events));

  const sweep = singleFlight("[records] sweep", async () => {
    const counts = await sweepRecords(maintenanceSql, {
      registry: opts.registry,
      instanceId: opts.instanceId,
      now: now().toISOString(),
      maxAgeSec: ORPHAN_MAX_AGE_SEC,
      historyDays,
    });
    if (Object.values(counts).some((n) => n > 0)) {
      coreLog.info(`[records] sweep ${JSON.stringify(counts)}`);
    }
    const metadata = await pruneObservationMetadata(maintenanceSql, {
      now: now().toISOString(),
      historyDays,
    });
    if (Object.values(metadata).some((n) => n > 0))
      coreLog.info(`[records] observation metadata ${JSON.stringify(metadata)}`);
    const revisions = await pruneRevisions(maintenanceSql, {
      now: now().toISOString(),
      historyDays,
    });
    if (revisions > 0) coreLog.info(`[records] pruned ${revisions} revision(s)`);
  });
  jobs.push(every(RECORD_SWEEP_CRON, sweep));

  const fusionFlips = singleFlight("[records] fusion freshness", async () => {
    const flipped = await refreshFlippedFusions(sql, opts.registry, {
      now: now().toISOString(),
      instanceId: opts.instanceId,
    });
    if (flipped > 0) coreLog.info(`[records] refreshed the fusions of ${flipped} source(s)`);
  });
  jobs.push(every(FUSION_FLIP_CRON, fusionFlips));

  return stop;
}
