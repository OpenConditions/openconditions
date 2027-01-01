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
import { rawArchiveOptionsFromEnv } from "./raw/archive.js";
import { evictionPolicyFromEnv, evictRawPayloads } from "./raw/evict.js";
import { purgeForbiddenRaw } from "./raw/purge.js";
import { singleFlight } from "./single-flight.js";

/** How often expired and orphaned records are tombstoned, old tombstones purged and old revisions pruned. */
const RECORD_SWEEP_CRON = "*/5 * * * *";
/** Fusions are refreshed for the sources whose freshness flipped, every five minutes. */
const FUSION_FLIP_CRON = "2-59/5 * * * *";
/** History partitions are created ahead and dropped behind every hour. */
const PARTITION_CRON = "5 * * * *";
/** Hourly rollups run after the partition job; the daily ones once the night's lateness has passed. */
const HOURLY_ROLLUP_CRON = "15 * * * *";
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
 * The hourly partition run. A lock held past the pool's lock_timeout leaves
 * the work to the next run: partitions exist days ahead of any write. Then
 * the partitions that closed are analyzed, before the rollup reads them.
 */
export async function maintainPartitionsHourly(
  sql: postgres.Sql,
  registry: Registry,
  now: Date,
): Promise<void> {
  try {
    const { created, dropped } = await maintainPartitions(sql, registry, now);
    if (created.length + dropped.length > 0) {
      coreLog.info(`[records] partitions +${created.length} -${dropped.length}`);
    }
  } catch (err) {
    if (!isLockTimeout(err)) throw err;
    coreLog.warn("[records] partitions: a lock is held, left to the next run");
  }
  const analyzed = await analyzeClosedObservationPartitions(sql, { now });
  if (analyzed.length > 0) coreLog.info(`[records] analyzed ${analyzed.join(", ")}`);
}

/**
 * A job that hands `refresh` the windows its runs cover, one after the
 * other: each run takes the time since the previous run (the first, the
 * hour before it), so a freshness flip between two runs is seen once.
 */
export function windowedRuns(
  refresh: (window: { from: string; to: string }) => Promise<number>,
  now: () => Date,
): () => Promise<number> {
  let from: Date | undefined;
  return async () => {
    const to = now();
    const window = {
      from: (from ?? new Date(to.getTime() - 3_600_000)).toISOString(),
      to: to.toISOString(),
    };
    const flipped = await refresh(window);
    from = to;
    return flipped;
  };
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
  const stop = () => {
    for (const job of jobs) job.stop();
  };
  if (role !== "primary") return stop;

  const rollupDays = rollupRetentionDaysFromEnv(env);
  const partitions = singleFlight("[records] partitions", () =>
    maintainPartitionsHourly(maintenanceSql, opts.registry, now()),
  );
  jobs.push(every(PARTITION_CRON, partitions));

  for (const [period, cron] of [
    ["hourly", HOURLY_ROLLUP_CRON],
    ["daily", DAILY_ROLLUP_CRON],
  ] as const) {
    const rollup = singleFlight(`[records] ${period} rollup`, async () => {
      const at = now();
      const { rows } = await rollupObservations(maintenanceSql, {
        registry: opts.registry,
        period,
        now: at,
      });
      if (rows > 0) coreLog.info(`[records] ${period} rollup wrote ${rows} row(s)`);
      if (period === "daily") {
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
      }
    });
    jobs.push(every(cron, rollup));
  }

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

  const flips = windowedRuns(
    (window) =>
      refreshFlippedFusions(sql, opts.registry, { ...window, instanceId: opts.instanceId }),
    now,
  );
  const fusionFlips = singleFlight("[records] fusion freshness", async () => {
    const flipped = await flips();
    if (flipped > 0) coreLog.info(`[records] refreshed the fusions of ${flipped} source(s)`);
  });
  jobs.push(every(FUSION_FLIP_CRON, fusionFlips));

  return stop;
}
