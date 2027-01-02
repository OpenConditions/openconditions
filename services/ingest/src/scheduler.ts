import { isDeepStrictEqual } from "node:util";
import { coreLog, type SecretsKey } from "@openconditions/core/server";
import {
  type CatalogFeed,
  createFetchState,
  forgetAnswers,
} from "@openconditions/ingest-framework";
import { lockInstanceRevision } from "@openconditions/storage";
import { Cron } from "croner";
import type postgres from "postgres";
import { fetch as undiciFetch } from "undici";
import type { PermittedFeed } from "./acquisition/permit.js";
import type { AcquisitionPlan } from "./acquisition/plan.js";
import { runJob } from "./authority/auxiliary.js";
import type { WorkAuthority } from "./authority/lease.js";
import { closeAbandonedAttempts } from "./authority/permit.js";
import { underRole } from "./authority/role-sql.js";
import type { Work } from "./authority/work.js";
import { NoRoom, type StorageGuard } from "./capacity/guard.js";
import { guardedArchive } from "./capacity/guarded-archive.js";
import { heldPoll } from "./capacity/held-polls.js";
import {
  type BeforeBatch,
  jobCheckpoint,
  jobPlan,
  type StorageJob,
  scratchBytes,
} from "./capacity/jobs.js";
import type { Allocation } from "./capacity/reservations.js";
import { MIB } from "./capacity/sizing.js";
import type { CredentialSource } from "./credentials/source.js";
import { factsOf, slotOf } from "./domains.js";
import { feedOffsetSec, SPEED_REFRESH_MINUTES } from "./feed-cron.js";
import { urlHost } from "./feed-host.js";
import { type FeedJob, type FeedMemory, scheduleFeed } from "./feed-job.js";
import type { FeedMetrics } from "./feed-metrics.js";
import { createBindingDrain } from "./feed-poll.js";
import type { FeedStatusStore } from "./feed-status.js";
import type { ImporterRunner } from "./importers/runner.js";
import { createOAuthGrants } from "./oauth-grants.js";
import {
  archiveDir,
  buildDailyArchive,
  lastArchiveBytes,
  pruneWithdrawnArchives,
} from "./pipeline/archive-build.js";
import { deriveBaselines } from "./pipeline/baseline-derive.js";
import { drainBindingQueue as defaultDrainBindingQueue } from "./pipeline/bind-records.js";
import { updateFintrafficNativeBaselines } from "./pipeline/fintraffic-native.js";
import { loadOsmRegions, overpassInterpreterUrls } from "./pipeline/osm-import.js";
import { resolveOsmMaxspeed } from "./pipeline/osm-maxspeed.js";
import { rebindOnBoot } from "./pipeline/rebind.js";
import { createOpenlrClient, type runSource as defaultRunSource } from "./pipeline/run.js";
import { deriveSegmentProfiles } from "./pipeline/segment-profile.js";
import { runSegmentRebuild } from "./pipeline/segment-rebuild.js";
import { refreshSegmentSpeed } from "./pipeline/segment-speed.js";
import {
  pruneSourcePollAttempts,
  readSourceOperationalStatus,
  type SourceOperationalStatus,
  type SourceStatusReader,
} from "./pipeline/source-status.js";
import { bindTravelTimeRoutes, travelTimeRoutingFromEnv } from "./pipeline/travel-time-match.js";
import { createRawArchive, rawArchiveOptionsFromEnv } from "./raw/archive.js";
import { collectReleases } from "./releases/store.js";
import { archiveReadiness } from "./setup/recovery.js";
import type { InFlight } from "./shutdown.js";
import { singleFlight } from "./single-flight.js";

type Sql = postgres.Sql;

export const SEGMENT_SPEED_CRON = `*/${SPEED_REFRESH_MINUTES} * * * *`;
/** When new and changed travel-time routes are matched: between two speed refreshes, for the later one. */
const TRAVEL_TIME_CRON = "2-59/5 * * * *";
/** How often the source-poll history is pruned. */
const POLL_HISTORY_CRON = "*/5 * * * *";
/** How often importer releases nobody needs any more are dropped. */
const RELEASE_CRON = "23 * * * *";
/**
 * When the nightly baseline derivation runs (UTC). It reads the hourly
 * `traffic.speed` rollup the record jobs keep current.
 */
const BASELINE_CRON = "0 3 * * *";
/** When the nightly static-archive (GeoParquet published-view) build runs (UTC) — after the baseline derivation. */
const ARCHIVE_CRON = "30 3 * * *";
/** When the weekly segment-spine rebuild (import->build->openlr->match) runs (UTC). */
const SEGMENT_CRON = "0 4 * * 1";
/** Independent weekly fallback when scheduled graph rebuilds are disabled. */
const SEGMENT_PROFILE_CRON = "30 3 * * 1";

/** Status timestamps consulted to decide whether a feed needs a startup catch-up. */
export type CatchUpStatus = Pick<
  SourceOperationalStatus,
  "lastNetworkSuccessAt" | "lastAttemptAt" | "lastOutcome"
>;

const UNRESOLVED_HOST_GROUP = "";

/**
 * Extracts the lowercase hostname a feed polls from its configured endpoints,
 * preferring data endpoints over reference decoders. Returns undefined when no
 * endpoint carries a concrete http(s) hostname.
 */
export function feedHost(feed: Pick<CatalogFeed, "endpoints">): string | undefined {
  const endpoints = Object.values(feed.endpoints);
  for (const dataOnly of [true, false]) {
    for (const endpoint of endpoints) {
      if (dataOnly && endpoint.decoder !== undefined) continue;
      if (!dataOnly && endpoint.decoder === undefined) continue;
      const raw = endpoint.urls?.[0] ?? endpoint.url;
      if (raw === undefined) continue;
      const host = urlHost(raw);
      if (host !== undefined) return host;
    }
  }
  return undefined;
}

function isWithinCadence(timestamp: string | undefined, cadenceMs: number, nowMs: number): boolean {
  if (!timestamp) return false;
  const parsed = Date.parse(timestamp);
  if (!Number.isFinite(parsed)) return false;
  return nowMs - parsed < cadenceMs;
}

/**
 * Whether a feed should run a startup catch-up: true when neither its last
 * durable network success nor its last recorded poll attempt (success or
 * failure) is younger than its cadence. One held for want of room asked
 * nothing that counts: the restart may well be what gave it room.
 */
export function needsCatchUp(
  cadenceSec: number,
  status: CatchUpStatus | undefined,
  nowMs: number,
): boolean {
  if (!status) return true;
  const cadenceMs = cadenceSec * 1000;
  if (isWithinCadence(status.lastNetworkSuccessAt, cadenceMs, nowMs)) return false;
  return status.lastOutcome === "held" || !isWithinCadence(status.lastAttemptAt, cadenceMs, nowMs);
}

/**
 * Plans startup catch-up delays for a set of scheduled feeds. Feeds are grouped
 * by the host they poll (feeds without a resolvable host form their own group).
 * Within each host group, feeds needing a catch-up are ordered by their
 * per-feed seconds offset and spaced so the host's catch-up start rate does not
 * exceed its steady-state poll rate (sum of `1 / cadenceSec` over that host's
 * scheduled feeds). The first feed of every group starts after a delay of its
 * per-feed seconds offset (0-59 s). Any feed whose spaced delay would reach or
 * exceed its own cadence is omitted so its regular cron fires first.
 */
export function planCatchUps<T extends Pick<CatalogFeed, "id" | "cadenceSec" | "endpoints">>(
  feeds: readonly T[],
  statuses: ReadonlyMap<string, CatchUpStatus>,
  nowMs: number,
): Map<string, number> {
  const groups = new Map<string, { ratePerSec: number; due: T[] }>();
  for (const feed of feeds) {
    const key = feedHost(feed) ?? UNRESOLVED_HOST_GROUP;
    let group = groups.get(key);
    if (!group) {
      group = { ratePerSec: 0, due: [] };
      groups.set(key, group);
    }
    group.ratePerSec += 1 / feed.cadenceSec;
    if (needsCatchUp(feed.cadenceSec, statuses.get(feed.id), nowMs)) {
      group.due.push(feed);
    }
  }

  const delays = new Map<string, number>();
  for (const { ratePerSec, due } of groups.values()) {
    due.sort((a, b) => feedOffsetSec(a.id) - feedOffsetSec(b.id) || a.id.localeCompare(b.id));
    const first = due[0];
    if (!first) continue;
    const firstDelayMs = feedOffsetSec(first.id) * 1000;
    const spacingMs = 1000 / ratePerSec;
    for (const [i, feed] of due.entries()) {
      const delayMs = Math.round(firstDelayMs + i * spacingMs);
      if (delayMs >= feed.cadenceSec * 1000) continue;
      delays.set(feed.id, delayMs);
    }
  }
  return delays;
}

/** Arm a planned catch-up unless the regular cron runs at or before it. */
export function scheduleCatchUp(
  feed: Pick<CatalogFeed, "id">,
  job: Pick<Cron, "nextRun" | "trigger" | "isStopped">,
  delayMs: number,
  nowMs: number,
): (() => void) | undefined {
  const next = job.nextRun(new Date(nowMs));
  if (next !== null && next.getTime() <= nowMs + delayMs) return undefined;
  coreLog.info(
    `[scheduler] ${feed.id}: scheduling startup catch-up in ${Math.round(delayMs / 1000)}s`,
  );
  const timer = setTimeout(() => {
    if (job.isStopped()) return;
    void job.trigger();
  }, delayMs);
  timer.unref?.();
  return () => clearTimeout(timer);
}

/**
 * Resolves a job's cron expression from an env var: unset or empty (Compose's
 * `${VAR:-}` unset-injection) falls back to `fallback`; the `off` sentinel
 * (case-insensitive) disables the job entirely by returning `null`.
 */
function pickCronExpression(env: NodeJS.ProcessEnv, key: string, fallback: string): string | null {
  const raw = env[key];
  if (raw == null || raw === "") return fallback;
  if (raw.trim().toLowerCase() === "off") return null;
  return raw;
}

function primarySchedules() {
  const segmentCron = pickCronExpression(process.env, "SEGMENT_REBUILD_CRON", SEGMENT_CRON);
  // A fixed delay can race a slow road import. Follow the actual activation
  // unless the operator chose a separate schedule or disabled either job.
  const afterRebuild = Boolean(segmentCron && !process.env["SEGMENT_PROFILE_CRON"]);
  return {
    segmentCron,
    afterRebuild,
    archiveCron: pickCronExpression(process.env, "ARCHIVE_CRON", ARCHIVE_CRON),
    segmentProfileCron: afterRebuild
      ? null
      : pickCronExpression(process.env, "SEGMENT_PROFILE_CRON", SEGMENT_PROFILE_CRON),
  };
}

/** A standby must reject a bad schedule before the platform stops the primary. */
export function validatePrimarySchedules(): void {
  for (const expression of Object.values(primarySchedules())) {
    if (typeof expression === "string") new Cron(expression).stop();
  }
}

export interface SchedulerOptions {
  /** The role every job runs under. */
  authority: WorkAuthority;
  /** What decodes the feeds' payloads: the installed release's readers. */
  importers?: ImporterRunner;
  /** The key the OAuth2 grants' tokens are sealed with in the database. */
  secretsKey: SecretsKey;
  /** Where each admitted poll reads its feed's credentials; absent, every feed is read without. */
  credentials?: CredentialSource;
  /** Tracks the feed polls and the binding queue's drain, so shutdown waits for them. */
  inFlight?: Pick<InFlight, "track">;
  /** Where the feed polls are measured; absent, they are not. */
  metrics?: FeedMetrics;
  /** What stops work the instance has no room for; absent, nothing does. */
  guard?: StorageGuard;
  /** Overridable durable status reader for startup catch-up; defaults to `readSourceOperationalStatus(sql)`. */
  readStatus?: SourceStatusReader;
  /** Overridable poll runner for unit tests. */
  runSource?: typeof defaultRunSource;
  /** Overridable clock for startup catch-up; defaults to `Date.now`. */
  now?: () => number;
}

/** What a large job asks the guard for before it begins. */
type RoomNeed = Parameters<StorageGuard["admit"]>;

/** What the scheduler works by: the part of a process's plan its jobs read. */
export type ScheduledPlan = Pick<
  AcquisitionPlan,
  "role" | "catalog" | "bulk" | "baseline" | "maxspeedSources" | "approvals"
> &
  Partial<Pick<AcquisitionPlan, "blocked" | "unprovided">>;

export interface Scheduler {
  /**
   * Takes another plan of the same role up while everything runs. A feed it no
   * longer names stops here with its poll under way; a new one starts; one that is
   * read or timed otherwise moves over ({@link FeedJob.adopt}); every other goes on
   * undisturbed. The jobs of the role itself read the new plan from their next run on.
   */
  adopt(plan: ScheduledPlan, importers?: ImporterRunner): void;
  /** Ends the work of single feeds at once, before the plan without them is there. */
  retire(ids: readonly string[], why: string): void;
  /** Stops all scheduled jobs; polls under way go on. */
  stop(): void;
}

/**
 * Starts one job per feed `plan` has this process poll and, on the primary,
 * the work one process of a deployment runs: the binding queue's drain, the
 * segment-speed refresh, poll-history pruning, the nightly and weekly jobs and
 * the boot rebind. A heavy process's polls leave their binding work queued for
 * the primary's next drain. The jobs contact no publisher the plan does not
 * name; the catalogue in it is only read for shared settings. Any scheduled feed whose last
 * durable network success and last recorded attempt are absent or at least one
 * cadence old runs one startup catch-up after a delay of its per-feed seconds
 * offset (0-59 s) plus per-host spacing so no host's catch-up start rate
 * exceeds its steady-state poll rate. The polls, the drain and the
 * segment-speed refresh write through `sql`; the poll-history pruning and the
 * nightly and weekly jobs through the maintenance pool.
 */
export function startScheduler(
  sql: Sql,
  maintenancePool: Sql,
  statusStore: FeedStatusStore,
  initial: ScheduledPlan,
  opts: SchedulerOptions,
): Scheduler {
  const primary = initial.role === "primary";
  /** The plan in force: every job reads it when it runs. */
  let plan = initial;
  let importers = opts.importers;
  const { inFlight, authority, guard } = opts;
  // What the jobs of the role write, and the polls do under permits of their own.
  const roleSql = underRole(sql, authority);
  const maintenanceSql = underRole(maintenancePool, authority);
  const jobs: Cron[] = [];
  const jobDeps = {
    sql: maintenanceSql,
    authority,
    fetch: undiciFetch as unknown as typeof fetch,
  };
  const feeds = new Map<string, FeedJob>();
  /** What paused feeds knew, for when they go on. */
  const parked = new Map<string, FeedMemory>();
  const catchUps = new Map<string, () => void>();
  let stopped = false;
  /** A job of the role: it does not begin once the role is in doubt. */
  const schedulerJob = (expression: string, name: string, run: () => Promise<void>): Cron => {
    const once = singleFlight(`[scheduler] ${name}`, run);
    return new Cron(expression, { catch: true }, () => (authority.assured ? once() : undefined));
  };
  const shutdown = new AbortController();
  const fetchState = createFetchState();
  const openlrClient = createOpenlrClient();
  const files = createRawArchive(sql, rawArchiveOptionsFromEnv());
  const raw = guard ? guardedArchive(files, guard) : files;
  const bindingDrain = primary
    ? createBindingDrain(
        () => defaultDrainBindingQueue(roleSql, { now: () => new Date().toISOString() }),
        inFlight,
      )
    : undefined;

  // Independent writers and retries need a drain even when the primary polls no feeds.
  if (bindingDrain) jobs.push(new Cron("* * * * *", { catch: true }, bindingDrain.request));

  const start = (feed: PermittedFeed) => {
    const memory = parked.get(feed.id);
    parked.delete(feed.id);
    const job = scheduleFeed(
      feed,
      {
        sql,
        statusStore,
        // undici's fetch (not the global) so the egress guard's IP-pinning
        // dispatcher is honored — the global fetch rejects a foreign undici Agent.
        deps: {
          sql,
          fetch: undiciFetch as unknown as typeof fetch,
          authority,
          now: () => new Date().toISOString(),
          openlrClient,
          ...(factsOf(feed).retention.raw === "never" ? {} : { raw }),
          ...(guard ? { storage: guard } : {}),
          grantSession: (permit) => createOAuthGrants(sql, opts.secretsKey, Date.now, permit),
          ...(opts.credentials ? { credentialSource: opts.credentials } : {}),
          ...(importers ? { importers } : {}),
          // A pass over thousands of files may have hours to go: a shutdown does not wait for it.
          ...(factsOf(feed).delivery === "generation" ? { signal: shutdown.signal } : {}),
          stopping: shutdown.signal,
          fetchState,
        },
        keepsAnswers: true,
        ...(inFlight ? { inFlight } : {}),
        ...(bindingDrain ? { bindingDrain } : {}),
        ...(guard ? { held: (bytes, current) => heldPoll(current, guard, bytes) } : {}),
        ...(opts.metrics ? { metrics: opts.metrics } : {}),
        ...(plan.unprovided ? { unprovided: plan.unprovided } : {}),
        ...(opts.runSource ? { runSource: opts.runSource } : {}),
      },
      memory,
    );
    if (job) feeds.set(feed.id, job);
    else if (memory) parked.set(feed.id, memory);
  };

  const end = (id: string, why: string, keep = false) => {
    catchUps.get(id)?.();
    catchUps.delete(id);
    const memory = feeds.get(id)?.retire(why);
    feeds.delete(id);
    if (!keep) forget(id);
    else if (memory !== undefined) parked.set(id, memory);
  };
  /** What a withdrawn feed's publisher sent is not kept, in memory either. */
  const forget = (id: string) => {
    parked.delete(id);
    forgetAnswers(id, fetchState);
  };

  /** Plans a first poll for the feeds of `ids` that are due for one. */
  const catchUp = (ids: ReadonlySet<string>) => {
    if (ids.size === 0) return;
    const readStatus = opts.readStatus ?? (() => readSourceOperationalStatus(sql));
    const now = opts.now ?? Date.now;
    void readStatus()
      .then((statuses) => {
        if (stopped) return;
        const nowMs = now();
        const planned = planCatchUps(
          [...feeds.values()].map(({ feed }) => feed),
          statuses,
          nowMs,
        );
        for (const [id, job] of feeds) {
          const delayMs = planned.get(id);
          if (delayMs === undefined || !ids.has(id)) continue;
          catchUps.get(id)?.();
          const cancel = scheduleCatchUp(job.feed, job, delayMs, nowMs);
          if (cancel) catchUps.set(id, cancel);
        }
      })
      .catch((err: unknown) => coreLog.warn("[scheduler] startup catch-up check failed", err));
  };

  for (const feed of plan.bulk) start(feed);
  catchUp(new Set(feeds.keys()));
  /** The jobs about to run since there is room for them, which the next look leaves alone. */
  const makingUp = new Set<FeedJob>();
  /** The large jobs of the role that found no room, each with what it needs. */
  type Retry = Cron | (() => Promise<void>);
  const withoutRoom = new Map<string, { needs: RoomNeed; job: Retry }>();
  // A feed of one poll a day would else wait for tomorrow's, and a weekly rebuild for
  // next week's. The feeds are spread as at a start.
  const stopWaiting = guard?.onLook(() => {
    for (const job of feeds.values()) {
      if (makingUp.has(job) || !job.hasRoomAgain) continue;
      catchUps.get(job.feed.id)?.();
      const timer = setTimeout(() => {
        makingUp.delete(job);
        if (!job.isStopped() && job.waitsForRoom) void job.trigger();
      }, feedOffsetSec(job.feed.id) * 1000);
      timer.unref();
      makingUp.add(job);
      catchUps.set(job.feed.id, () => {
        makingUp.delete(job);
        clearTimeout(timer);
      });
    }
    for (const [name, { needs, job }] of withoutRoom) {
      const [work, place = "database", bytes = 0] = needs;
      if (guard.holds(work) !== undefined || guard.lacks(place, bytes) !== undefined) continue;
      withoutRoom.delete(name);
      if (typeof job === "function") {
        if (!stopped && authority.assured) void job();
      } else if (!job.isStopped()) void job.trigger();
    }
  });
  /** Whether a large job of the role has the room it needs; one that has not runs once there is. */
  const reserveJob = async (name: string, job: Retry, ...needs: RoomNeed) => {
    withoutRoom.delete(name);
    try {
      return await guard?.admit(...needs);
    } catch (err) {
      if (!(err instanceof NoRoom)) throw err;
      coreLog.error(`[scheduler] ${name}: ${err.message}; it runs once there is room`);
      withoutRoom.set(name, { needs, job });
      return false as const;
    }
  };

  const scheduler: Scheduler = {
    adopt(next, readers) {
      if (stopped) return;
      plan = next;
      importers = readers ?? importers;
      const wanted = new Map(next.bulk.map((feed) => [feed.id, feed]));
      for (const [id, job] of [...feeds]) {
        const feed = wanted.get(id);
        if (feed === undefined) end(id, "is not polled here any more", next.blocked?.has(id));
        // Another format is another feed in all but name.
        else if (
          feed.domain !== job.feed.domain ||
          !isDeepStrictEqual(slotOf(feed), slotOf(job.feed))
        )
          end(id, "changed its format");
        else if (next.unprovided?.has(id)) end(id, "has no credentials to go by", true);
        else job.adopt(feed, importers);
      }
      for (const id of parked.keys()) {
        if (!wanted.has(id) && !next.blocked?.has(id)) forget(id);
      }
      const added = next.bulk.filter((feed) => !feeds.has(feed.id));
      for (const feed of added) start(feed);
      catchUp(new Set(added.map(({ id }) => id)));
    },
    retire(ids, why) {
      for (const id of ids) end(id, why, true);
    },
    stop() {
      stopped = true;
      stopWaiting?.();
      for (const cancel of catchUps.values()) cancel();
      catchUps.clear();
      shutdown.abort(Error("scheduler shutdown"));
      for (const job of [...jobs, ...feeds.values()]) job.stop();
      bindingDrain?.stop();
    },
  };

  if (!primary) return scheduler;

  // Use the same interpreters as the on-demand OpenStreetMap feeds.
  const overpassUrls = () => overpassInterpreterUrls(plan.catalog.credentials);

  // Reserve independently of the graph job. A separately scheduled profile,
  // speed refresh or baseline run can overlap a poll on either role.
  const derive = async (
    kind: Exclude<StorageJob, "graph">,
    job: Retry,
    run: (beforeBatch?: BeforeBatch) => Promise<void>,
  ) => {
    const estimate = guard ? await jobPlan(maintenanceSql, kind) : undefined;
    const claim = estimate
      ? await reserveJob(kind, job, "rebuild", "database", estimate.total)
      : undefined;
    if (claim === false) return;
    try {
      await run(
        claim && estimate ? jobCheckpoint(claim, authority, () => estimate.walBytes) : undefined,
      );
    } finally {
      await claim?.release();
    }
  };

  // Fuses the latest site readings onto the segment spine. Expired and
  // orphaned records are swept by the record jobs.
  const travelTimes = travelTimeRoutingFromEnv();
  const segmentSpeedJob: Cron = schedulerJob(SEGMENT_SPEED_CRON, "segment-speed refresh", () =>
    derive("speeds", segmentSpeedJob, async (beforeBatch) => {
      await refreshSegmentSpeed(roleSql, () => new Date().toISOString(), {
        travelTimes,
        beforeBatch,
      });
    }),
  );
  coreLog.info(`[scheduler] registered segment-speed refresh (${SEGMENT_SPEED_CRON})`);
  jobs.push(segmentSpeedJob);

  if (travelTimes) {
    // A job of its own: matching a national table for the first time takes
    // several runs, and the measured speeds must not wait for any of them.
    const travelTimeJob: Cron = schedulerJob(TRAVEL_TIME_CRON, "travel-time matching", () =>
      derive("routes", travelTimeJob, async (beforeBatch) => {
        const { bound, matched, more } = await bindTravelTimeRoutes(
          maintenanceSql,
          () => new Date().toISOString(),
          { beforeBatch },
        );
        if (bound > 0)
          coreLog.info(
            `[scheduler] travel-time matching: ${matched} of ${bound} routes matched` +
              (more ? ", more to do" : ""),
          );
      }),
    );
    coreLog.info(
      `[scheduler] travel times supply routing speeds; registered their matching (${TRAVEL_TIME_CRON})`,
    );
    jobs.push(travelTimeJob);
  }

  // Poll history is independent of publishing a source's records. Keep each
  // cleanup bounded and single-flight, including during a catch-up backlog.
  const pollHistoryJob = schedulerJob(POLL_HISTORY_CRON, "source-poll retention", async () => {
    // A worker that stopped for good closes nothing itself.
    const abandoned = await closeAbandonedAttempts(maintenanceSql);
    if (abandoned > 0) coreLog.warn(`[scheduler] closed ${abandoned} abandoned poll attempt(s)`);
    const { deleted } = await pruneSourcePollAttempts(maintenanceSql);
    if (deleted > 0) coreLog.info(`[scheduler] pruned ${deleted} old source-poll attempt(s)`);
  });
  jobs.push(pollHistoryJob);

  const releaseJob = schedulerJob(RELEASE_CRON, "release retention", async () => {
    const { releases, contents } = (await maintenanceSql.begin(async (tx) => {
      await lockInstanceRevision(tx);
      return collectReleases(tx);
    })) as { releases: number; contents: number };
    if (releases + contents > 0) {
      coreLog.info(`[scheduler] dropped ${releases} importer release(s), ${contents} part(s)`);
    }
  });
  jobs.push(releaseJob);

  const baselineJob: Cron = schedulerJob(BASELINE_CRON, "baseline derivation", () =>
    derive("baselines", baselineJob, async (beforeBatch) => {
      const checked =
        (commit: Work["commit"]): Work["commit"] =>
        (write) =>
          commit(async (tx) => {
            await beforeBatch?.(tx);
            return write(tx);
          });
      for (const feed of plan.baseline) {
        if (feed.format !== "fintraffic-tms" || plan.unprovided?.has(feed.id)) continue;
        const readers = importers;
        const native = await runJob(
          { ...jobDeps, importers: readers },
          { feed },
          ({ fetch, commit }) =>
            updateFintrafficNativeBaselines(maintenanceSql, feed, {
              ...(readers ? { importers: readers } : {}),
              fetch,
              commit: checked(commit),
              now: () => new Date(),
              batchCap: 200,
            }),
        );
        if (native)
          coreLog.info(`[scheduler] fintraffic native baselines: ${native.updated} updated`);
      }
      const { upserted } = await deriveBaselines(maintenanceSql, { beforeBatch });
      coreLog.info(`[scheduler] baselines: upserted ${upserted}`);

      // Fills sensors that still lack any baseline (native/derived always win —
      // this only runs after both, so it never clobbers a better method). Off
      // unless the operator turned it on: the plan then names the sources.
      const { maxspeedSources, approvals } = plan;
      if (maxspeedSources.length === 0) return;
      const readers = importers;
      const osm = await runJob(
        { ...jobDeps, importers: readers },
        { name: "@osm-maxspeed" },
        ({ fetchFor, commit }) =>
          resolveOsmMaxspeed(maintenanceSql, maxspeedSources, {
            ...(readers ? { importers: readers } : {}),
            approvals,
            fetchFor,
            commit: checked(commit),
            now: () => new Date().toISOString(),
            batchCap: 200,
            overpassUrl: overpassUrls(),
          }),
      );
      if (osm) coreLog.info(`[scheduler] osm-maxspeed fallback: ${osm.updated} baseline(s)`);
    }),
  );
  coreLog.info(`[scheduler] registered nightly baseline derivation (${BASELINE_CRON})`);
  jobs.push(baselineJob);

  const { archiveCron, segmentProfileCron, segmentCron, afterRebuild } = primarySchedules();
  if (archiveCron) {
    const archiveJob: Cron = schedulerJob(archiveCron, "archive build", async () => {
      // A night's files stand for all there is: not while a restored instance still reads its feeds.
      const readiness = await archiveReadiness(maintenanceSql);
      if (readiness === "waiting") {
        coreLog.info(
          "[scheduler] no archive tonight: feeds of the restored instance are not back yet",
        );
      }
      // Withdrawn records leave the kept files whether or not a new one is built.
      const margin = 32 * MIB;
      const estimate = readiness === "waiting" ? 0 : (await lastArchiveBytes()) + margin;
      const claim =
        readiness === "waiting"
          ? false
          : await reserveJob("archive build", archiveJob, "export", "archive", estimate);
      if (claim === false) {
        await pruneWithdrawnArchives(maintenanceSql, archiveDir());
        return;
      }
      if (readiness === "partial") {
        coreLog.warn(
          "[scheduler] building a partial archive: some feeds have not returned seven days after resume",
        );
      }
      try {
        let checked = 0;
        let next = 0;
        const built = await buildDailyArchive(maintenanceSql, {
          async progress(bytes) {
            if (!claim || (bytes < next && performance.now() - checked < 5000)) return;
            await claim.resize(Math.max(margin, estimate - bytes));
            checked = performance.now();
            next = bytes + 8 * MIB;
          },
        });
        if (!built) await pruneWithdrawnArchives(maintenanceSql, archiveDir());
      } finally {
        await claim?.release();
      }
    });
    coreLog.info(`[scheduler] registered nightly static-archive build (${archiveCron})`);
    jobs.push(archiveJob);
  } else {
    coreLog.info("[scheduler] nightly static-archive build disabled (ARCHIVE_CRON=off)");
    // Files of earlier nights are still served: what was erased since has to leave them.
    const pruneJob = schedulerJob(ARCHIVE_CRON, "archive pruning", async () => {
      await pruneWithdrawnArchives(maintenanceSql, archiveDir());
    });
    jobs.push(pruneJob);
  }

  const deriveProfiles: () => Promise<void> = singleFlight("[scheduler] segment profiles", () =>
    derive("profiles", deriveProfiles, async (beforeBatch) => {
      const { upserted } = await deriveSegmentProfiles(
        maintenanceSql,
        () => new Date().toISOString(),
        { beforeBatch },
      );
      coreLog.info(`[scheduler] segment profiles: upserted ${upserted}`);
    }),
  );
  if (segmentProfileCron) {
    const segmentProfileJob = schedulerJob(
      segmentProfileCron,
      "segment profile derivation",
      deriveProfiles,
    );
    coreLog.info(
      `[scheduler] registered weekly segment profile derivation (${segmentProfileCron})`,
    );
    jobs.push(segmentProfileJob);
  } else if (afterRebuild) {
    coreLog.info("[scheduler] deriving segment profiles after graph activation");
  } else {
    coreLog.info(
      "[scheduler] weekly segment profile derivation disabled (SEGMENT_PROFILE_CRON=off)",
    );
  }

  if (segmentCron) {
    const segmentJob: Cron = schedulerJob(segmentCron, "segment rebuild", async () => {
      const name = "segment rebuild";
      let peak = guard ? await jobPlan(maintenanceSql, "graph") : undefined;
      const claim = peak
        ? await reserveJob(name, segmentJob, "rebuild", "database", peak.total)
        : undefined;
      if (claim === false) return;
      let scratch: Allocation | undefined;
      let ready = false;
      try {
        const regions = loadOsmRegions(process.env);
        if (guard && regions.length) {
          const temp = await reserveJob(
            name,
            segmentJob,
            "scratch",
            "scratch",
            scratchBytes(regions),
          );
          if (temp === false) return;
          scratch = temp;
        }
        const beforeBatch = claim
          ? jobCheckpoint(claim, authority, () => peak?.walBytes ?? 0)
          : undefined;
        const readers = importers;
        const counts = await runJob(
          { ...jobDeps, importers: readers },
          { name: "@road-graph" },
          ({ fetch, gate, permit, signal }) =>
            runSegmentRebuild(
              underRole(
                maintenancePool,
                authority,
                permit,
                beforeBatch ? { hold: beforeBatch } : undefined,
              ),
              {
                ...(readers ? { importers: readers } : {}),
                scratch,
                signal,
                beforeBatch,
                ...(claim
                  ? {
                      recheck: async (incoming?: number) => {
                        const next = await jobPlan(maintenanceSql, "graph", incoming);
                        if (!peak || next.total > peak.total) peak = next;
                        await claim.resize(peak.total);
                      },
                    }
                  : {}),
                fetch,
                gate,
                now: () => new Date().toISOString(),
                overpassUrl: overpassUrls(),
              },
            ),
        );
        if (!counts) return;
        coreLog.info(
          `[scheduler] segment rebuild: imported ${counts.imported}, built ${counts.built}, ` +
            `encoded ${counts.encoded}, matched ${counts.matched}, rebound ${counts.rebound}`,
        );
        ready = counts.graphReady;
      } catch (error) {
        if (error instanceof NoRoom && error.bytes) {
          withoutRoom.set(name, {
            needs:
              error.place === "scratch"
                ? ["scratch", "scratch", error.bytes]
                : ["rebuild", "database", Math.max(peak?.total ?? 0, error.bytes)],
            job: segmentJob,
          });
        }
        throw error;
      } finally {
        await Promise.all([scratch?.release(), claim?.release()]);
      }
      if (afterRebuild && ready) await deriveProfiles();
    });
    coreLog.info(`[scheduler] registered weekly segment rebuild (${segmentCron})`);
    jobs.push(segmentJob);
  } else {
    coreLog.info("[scheduler] weekly segment rebuild disabled (SEGMENT_REBUILD_CRON=off)");
  }

  // Bind whatever is unbound or was bound by another resolver version (a new
  // deploy, or a first boot against an existing store), and drop the bindings
  // of situations no longer live. Fire-and-forget: feed pollers and server
  // start are not blocked, and a failure here is never fatal.
  void rebindOnBoot(roleSql, { now: () => new Date().toISOString() })
    .then((r) => {
      if (r.rebound > 0) coreLog.info(`[scheduler] startup rebind: ${r.rebound} bindings`);
    })
    .catch((err: unknown) => coreLog.warn("[scheduler] startup rebind failed", err));

  return scheduler;
}
