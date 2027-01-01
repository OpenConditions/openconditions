import { createHash } from "node:crypto";
import { join } from "node:path";
import { coreLog, type SecretsKey } from "@openconditions/core/server";
import {
  type CatalogFeed,
  createFetchState,
  type Env,
  hasCredentials,
  missingCredentials,
} from "@openconditions/ingest-framework";
import { Cron } from "croner";
import type postgres from "postgres";
import { fetch as undiciFetch } from "undici";
import { assertPermitted, type PermittedFeed } from "./acquisition/permit.js";
import type { AcquisitionPlan } from "./acquisition/plan.js";
import { runJob } from "./authority/auxiliary.js";
import type { WorkAuthority } from "./authority/lease.js";
import { closeAbandonedAttempts } from "./authority/permit.js";
import type { Retirements } from "./authority/retirements.js";
import { underRole } from "./authority/role-sql.js";
import { factsOf } from "./domains.js";
import { feedErrorMessage } from "./feed-error.js";
import type { FeedMetrics } from "./feed-metrics.js";
import type { FeedStatusStore } from "./feed-status.js";
import { createOAuthGrants } from "./oauth-grants.js";
import { loadAcquisitionCache, saveAcquisitionCache } from "./pipeline/acquisition-cache.js";
import { buildDailyArchive } from "./pipeline/archive-build.js";
import { deriveBaselines } from "./pipeline/baseline-derive.js";
import { drainBindingQueue as defaultDrainBindingQueue } from "./pipeline/bind-records.js";
import { updateFintrafficNativeBaselines } from "./pipeline/fintraffic-native.js";
import { overpassInterpreterUrls } from "./pipeline/osm-import.js";
import { resolveOsmMaxspeed } from "./pipeline/osm-maxspeed.js";
import { createParseGate } from "./pipeline/parse-gate.js";
import { rebindOnBoot } from "./pipeline/rebind.js";
import type { RunDeps, RunResult } from "./pipeline/run.js";
import {
  createOpenlrClient,
  createRoleState,
  runSource as defaultRunSource,
  pollTickSec,
} from "./pipeline/run.js";
import { deriveSegmentProfiles } from "./pipeline/segment-profile.js";
import { runSegmentRebuild } from "./pipeline/segment-rebuild.js";
import { refreshSegmentSpeed } from "./pipeline/segment-speed.js";
import {
  pruneSourcePollAttempts,
  readSourceOperationalStatus,
  recordUnpolled,
  type SourceOperationalStatus,
  type SourceStatusReader,
} from "./pipeline/source-status.js";
import { bindTravelTimeRoutes, travelTimeRoutingFromEnv } from "./pipeline/travel-time-match.js";
import { createRawArchive, rawArchiveOptionsFromEnv } from "./raw/archive.js";
import type { InFlight } from "./shutdown.js";
import { singleFlight } from "./single-flight.js";

type Sql = postgres.Sql;

/** Overridable deps so the run body is unit-testable without cron. */
export interface RunFeedOnceDeps {
  runSource?: typeof defaultRunSource;
  /** Where a poll asks for the binding queue to be drained. */
  bindingDrain?: Pick<BindingDrain, "request">;
  /** Where the poll is measured. */
  metrics?: FeedMetrics;
  now?: () => string;
}

/** The binding queue's drain, shared by every feed's polls. */
export interface BindingDrain {
  /** Drains the queue now, or once more after the drain under way. */
  request(): void;
  /** Starts no drain after the one under way. */
  stop(): void;
}

/**
 * The binding queue's one drain. Every poll may queue binding work, and a
 * drain reads the whole queue, so a poll asks for one rather than running
 * its own: a request while a drain runs is served by one more drain after
 * it. Two drains never bind the same work at once, and no poll waits for
 * one. `inFlight` tracks each drain, so shutdown waits for it.
 */
export function createBindingDrain(
  drain: () => Promise<unknown>,
  inFlight?: Pick<InFlight, "track">,
): BindingDrain {
  let running = false;
  let again = false;
  let stopped = false;
  const run = async () => {
    do {
      again = false;
      try {
        await drain();
      } catch (err) {
        coreLog.warn("[scheduler] binding queue drain failed", err);
      }
    } while (again && !stopped);
    running = false;
  };
  return {
    request() {
      if (stopped) return;
      if (running) {
        again = true;
        return;
      }
      running = true;
      const work = run();
      void (inFlight?.track(work) ?? work);
    },
    stop() {
      stopped = true;
    },
  };
}

/** Run one feed once and record the outcome in the status store; undefined when it threw. */
export async function runFeedOnce(
  src: CatalogFeed,
  deps: RunDeps,
  statusStore: FeedStatusStore,
  o: RunFeedOnceDeps = {},
): Promise<RunResult | undefined> {
  const run = o.runSource ?? defaultRunSource;
  const now = o.now ?? (() => new Date().toISOString());
  const finishPoll = o.metrics?.startPoll(src);
  try {
    const result = await run(src, deps);
    finishPoll?.(result);
    // No endpoint was due: the tick did no poll work, so there is nothing to
    // record; the shared binding queue is drained by the ticks that poll.
    if (result.notDue) return result;
    if (result.refused || result.superseded) {
      coreLog.info(
        `[scheduler] ${src.id}: ${result.refused ? `not started (${result.refused.reason})` : "superseded"}`,
      );
      return result;
    }
    if (result.error) {
      // runSource is fault-tolerant and swallows fetch/timeout/DNS/site-table
      // failures, returning {count:0, error} instead of throwing — record
      // those as errors too, or a down feed would look like a quiet success.
      const message = feedErrorMessage(src, result.error, deps.env);
      coreLog.error(`[scheduler] ${src.id}: ${message}`);
      statusStore.recordError(src.id, now(), message);
    } else {
      statusStore.recordSuccess(src.id, now(), result.count, result.durationMs, result.skipped);
    }
    // Flow feeds derive congestion situations too, so every poll may have queued work.
    o.bindingDrain?.request();
    return result;
  } catch (err) {
    const message = feedErrorMessage(src, err, deps.env);
    finishPoll?.({ error: message });
    coreLog.error(`[scheduler] ${src.id}: ${message}`);
    statusStore.recordError(src.id, now(), message);
    return undefined;
  }
}

/** How often the segment speeds are refreshed from the latest readings. */
const SPEED_REFRESH_MINUTES = 5;
export const SEGMENT_SPEED_CRON = `*/${SPEED_REFRESH_MINUTES} * * * *`;
/** When new and changed travel-time routes are matched: between two speed refreshes, for the later one. */
const TRAVEL_TIME_CRON = "2-59/5 * * * *";
/** How often the source-poll history is pruned. */
const POLL_HISTORY_CRON = "*/5 * * * *";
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

/**
 * A feed's poll ticks, set apart from the other feeds' by a second and minute
 * fixed by its id. Started on the same second, every feed opened its
 * connections and parsed at once: at :00 connections to unrelated publishers
 * timed out together, and the parses queued behind one another on the one
 * ingest thread.
 */
export function feedCron(feedId: string, cadenceSec: number, product?: string): string {
  const tickSec = pollTickSec(cadenceSec);
  if (tickSec < 60) return `*/${tickSec} * * * * *`;
  const offset = stableHash(feedId);
  const second = offset % 60;
  const mins = Math.round(tickSec / 60);
  // Reserve at least a minute for the heavy ingest worker to finish before
  // primary fuses speeds. Keep the stable seconds spread and poll frequency.
  const minute =
    product === "traveltimes" && mins === SPEED_REFRESH_MINUTES
      ? mins - 2
      : Math.floor(offset / 60) % mins;
  return mins >= 60 ? `${second} ${minute} * * * *` : `${second} ${minute}-59/${mins} * * * *`;
}

/** Per-feed seconds offset within a minute, fixed by its id. */
export function feedOffsetSec(feedId: string): number {
  return stableHash(feedId) % 60;
}

/** Status timestamps consulted to decide whether a feed needs a startup catch-up. */
export type CatchUpStatus = Pick<SourceOperationalStatus, "lastNetworkSuccessAt" | "lastAttemptAt">;

const UNRESOLVED_HOST_GROUP = "";

function urlHost(raw: string): string | undefined {
  try {
    const { protocol, hostname } = new URL(raw);
    if ((protocol !== "http:" && protocol !== "https:") || !hostname) return undefined;
    if (hostname.includes("{") || hostname.includes("}") || hostname.includes("$")) {
      return undefined;
    }
    return hostname.toLowerCase();
  } catch {
    const match = /^https?:\/\/([^/?#:]+)(?::\d+)?(?:[/?#]|$)/i.exec(raw);
    const host = match?.[1];
    if (!host || host.includes("{") || host.includes("}") || host.includes("$")) {
      return undefined;
    }
    return host.toLowerCase();
  }
}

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
 * failure) is younger than its cadence.
 */
export function needsCatchUp(
  cadenceSec: number,
  status: CatchUpStatus | undefined,
  nowMs: number,
): boolean {
  if (!status) return true;
  const cadenceMs = cadenceSec * 1000;
  if (isWithinCadence(status.lastNetworkSuccessAt, cadenceMs, nowMs)) return false;
  if (isWithinCadence(status.lastAttemptAt, cadenceMs, nowMs)) return false;
  return true;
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

/** FNV-1a: the same offset for a feed on every start and every instance. */
function stableHash(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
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

/** What every feed job shares. */
export interface FeedJobContext {
  sql: Sql;
  statusStore: FeedStatusStore;
  /** The run deps of every poll; each job adds its own role state. */
  deps: Omit<RunDeps, "roles" | "env">;
  /** Where credentials are read; defaults to `process.env`. */
  env?: Env;
  /** Tracks each poll, so shutdown waits for one in flight. */
  inFlight?: Pick<InFlight, "track">;
  /** Where each poll asks for the binding queue to be drained. */
  bindingDrain?: Pick<BindingDrain, "request">;
  /** Where the feed's polls are measured. */
  metrics?: FeedMetrics;
  /** Ends the feed's work here once its approval or definition moved on. */
  retirements?: Retirements;
  /** Overridable poll runner for unit tests. */
  runSource?: typeof defaultRunSource;
}

/**
 * Schedules one feed: a `croner` job on the feed's cadence, holding a
 * single-flight flag so slow runs do not overlap and the feed's role state,
 * so each poll fetches only the endpoints that are due. A feed missing a
 * credential it needs is not scheduled (not an error): its status names the
 * env vars to set, and it activates on the next start once they are. An
 * on-demand feed is never polled: a read fetches the cells it needs.
 */
export function scheduleFeed(feed: PermittedFeed, ctx: FeedJobContext): Cron | undefined {
  assertPermitted(feed);
  const { sql, statusStore } = ctx;
  const { owner } = ctx.deps.authority;
  if (feed.accessMode === "on_demand") return undefined;
  const env = ctx.env ?? process.env;
  if (feed.disabled) return undefined;
  const missing = missingCredentials(feed, env);
  if (missing.length > 0) {
    coreLog.warn(
      `[scheduler] ${feed.domain}/${feed.id}: skipped — set ${missing.join(", ")} to enable`,
    );
    void recordUnpolled(sql, owner, feed.id, {
      freshnessWindowSec: feed.freshnessWindowSec,
      outcome: "missing_configuration",
      error: `missing required configuration: ${missing.join(", ")}`,
    }).catch((err) => coreLog.error(`[scheduler] ${feed.id}: status write failed`, err));
    return undefined;
  }

  const cronExpr = feedCron(feed.id, feed.cadenceSec, feed.product);
  const retired = ctx.retirements?.signalFor(feed.id);
  const deps: RunDeps = {
    ...ctx.deps,
    env,
    roles: createRoleState(),
    ...(retired ? { retired } : {}),
  };
  const cacheConfig = createHash("sha256").update(JSON.stringify(feed)).digest("hex");
  const cachePath =
    factsOf(feed).retention.acquisition === "disk"
      ? join(env["OPENCONDITIONS_RAW_DIR"] || "./data/raw", "acquisition", `${feed.id}.cache`)
      : undefined;
  let loaded = false;
  let running = false;
  const run = async () => {
    if (running) {
      coreLog.debug(`[scheduler] ${feed.id}: skipping (previous run still active)`);
      ctx.metrics?.skipOverlap(feed);
      void recordUnpolled(sql, owner, feed.id, {
        freshnessWindowSec: feed.freshnessWindowSec,
        outcome: "skipped_overlap",
      }).catch((err) => coreLog.error(`[scheduler] ${feed.id}: overlap status failed`, err));
      return;
    }
    running = true;
    let result: RunResult | undefined;
    try {
      if (cachePath && !loaded) {
        const cache = await loadAcquisitionCache(cachePath, cacheConfig);
        deps.fetchState = cache?.state ?? createFetchState();
        if (cache) deps.roles = cache.roles;
        // Previous process starts may still occupy the shared IP's request window.
        deps.fetchState.pacers.set(feed.id, {
          starts: Array.from({ length: feed.requestLimits?.perMinute ?? 1 }, () => Date.now()),
          turn: Promise.resolve(),
        });
        loaded = true;
      }
      result = await runFeedOnce(feed, deps, statusStore, {
        ...(ctx.bindingDrain ? { bindingDrain: ctx.bindingDrain } : {}),
        ...(ctx.metrics ? { metrics: ctx.metrics } : {}),
        ...(ctx.runSource ? { runSource: ctx.runSource } : {}),
      });
    } finally {
      // A poll that lost its authority or never came to an end leaves nothing behind, on disk neither.
      const kept = result !== undefined && !result.superseded && !retired?.aborted;
      if (cachePath && kept && deps.roles && deps.fetchState) {
        await saveAcquisitionCache(cachePath, cacheConfig, deps.roles, deps.fetchState).catch(
          (error) => coreLog.error(`[scheduler] ${feed.id}: cache write failed`, error),
        );
      }
      running = false;
    }
  };
  const job = new Cron(cronExpr, { catch: true }, () => {
    const work = run();
    return ctx.inFlight?.track(work) ?? work;
  });
  retired?.addEventListener("abort", () => job.stop(), { once: true });
  ctx.metrics?.schedule(feed);
  coreLog.info(
    `[scheduler] registered ${feed.domain}/${feed.id} every ${feed.cadenceSec}s (${cronExpr})`,
  );
  return job;
}

export interface SchedulerOptions {
  /** The role every job runs under. */
  authority: WorkAuthority;
  /** Ends single feeds' work while the process runs on. */
  retirements?: Retirements;
  /** The key the OAuth2 grants' tokens are sealed with in the database. */
  secretsKey: SecretsKey;
  /** Tracks the feed polls and the binding queue's drain, so shutdown waits for them. */
  inFlight?: Pick<InFlight, "track">;
  /** Where the feed polls are measured; absent, they are not. */
  metrics?: FeedMetrics;
  /** Overridable durable status reader for startup catch-up; defaults to `readSourceOperationalStatus(sql)`. */
  readStatus?: SourceStatusReader;
  /** Overridable poll runner for unit tests. */
  runSource?: typeof defaultRunSource;
  /** Overridable clock for startup catch-up; defaults to `Date.now`. */
  now?: () => number;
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
 * nightly and weekly jobs through the maintenance pool. Returns a cancel function
 * that stops all scheduled jobs.
 */
export function startScheduler(
  sql: Sql,
  maintenancePool: Sql,
  statusStore: FeedStatusStore,
  plan: Pick<AcquisitionPlan, "role" | "catalog" | "bulk" | "baseline" | "maxspeedSources">,
  opts: SchedulerOptions,
): () => void {
  const primary = plan.role === "primary";
  const { inFlight, authority } = opts;
  // What the jobs of the role write, and the polls do under permits of their own.
  const roleSql = underRole(sql, authority);
  const maintenanceSql = underRole(maintenancePool, authority);
  const jobs: Cron[] = [];
  const jobDeps = {
    sql: maintenanceSql,
    authority,
    fetch: undiciFetch as unknown as typeof fetch,
  };
  const scheduled: { feed: CatalogFeed; job: Cron }[] = [];
  const cancelCatchUps: (() => void)[] = [];
  let stopped = false;
  /** A job of the role: it does not begin once the role is in doubt. */
  const schedulerJob = (expression: string, name: string, run: () => Promise<void>): Cron => {
    const once = singleFlight(`[scheduler] ${name}`, run);
    return new Cron(expression, { catch: true }, () => (authority.assured ? once() : undefined));
  };
  const shutdown = new AbortController();
  const openlrClient = createOpenlrClient();
  const raw = createRawArchive(sql, rawArchiveOptionsFromEnv());
  // One gate for all feeds: a large payload is parsed and written while no
  // other large one is, which bounds the heap two national registers need.
  const parseGate = createParseGate();
  // One holder of the OAuth2 grants, so the feeds of one account share its access token.
  const grants = createOAuthGrants(sql, opts.secretsKey);
  const bindingDrain = primary
    ? createBindingDrain(
        () => defaultDrainBindingQueue(roleSql, { now: () => new Date().toISOString() }),
        inFlight,
      )
    : undefined;

  // Independent writers and retries need a drain even when the primary polls no feeds.
  if (bindingDrain) jobs.push(new Cron("* * * * *", { catch: true }, bindingDrain.request));

  for (const feed of plan.bulk) {
    const job = scheduleFeed(feed, {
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
        parseGate,
        grants,
        // A pass over thousands of files may have hours to go: a shutdown does not wait for it.
        ...(factsOf(feed).delivery === "generation" ? { signal: shutdown.signal } : {}),
      },
      ...(inFlight ? { inFlight } : {}),
      ...(bindingDrain ? { bindingDrain } : {}),
      ...(opts.retirements ? { retirements: opts.retirements } : {}),
      ...(opts.metrics ? { metrics: opts.metrics } : {}),
      ...(opts.runSource ? { runSource: opts.runSource } : {}),
    });
    if (job) {
      jobs.push(job);
      scheduled.push({ feed, job });
    }
  }
  const stop = () => {
    stopped = true;
    for (const cancel of cancelCatchUps) {
      cancel();
    }
    cancelCatchUps.length = 0;
    shutdown.abort(Error("scheduler shutdown"));
    for (const job of jobs) {
      job.stop();
    }
    bindingDrain?.stop();
  };

  if (scheduled.length > 0) {
    const readStatus = opts.readStatus ?? (() => readSourceOperationalStatus(sql));
    const now = opts.now ?? Date.now;
    void readStatus()
      .then((statuses) => {
        if (stopped) return;
        const nowMs = now();
        const planned = planCatchUps(
          scheduled.map((entry) => entry.feed),
          statuses,
          nowMs,
        );
        for (const { feed, job } of scheduled) {
          const delayMs = planned.get(feed.id);
          if (delayMs === undefined) continue;
          const cancel = scheduleCatchUp(feed, job, delayMs, nowMs);
          if (cancel) cancelCatchUps.push(cancel);
        }
      })
      .catch((err: unknown) => coreLog.warn("[scheduler] startup catch-up check failed", err));
  }

  if (!primary) return stop;

  // Use the same interpreters as the on-demand OpenStreetMap feeds.
  const overpassUrl = overpassInterpreterUrls(plan.catalog.credentials);

  // Fuses the latest site readings onto the segment spine. Expired and
  // orphaned records are swept by the record jobs.
  const travelTimes = travelTimeRoutingFromEnv();
  const segmentSpeedJob = schedulerJob(SEGMENT_SPEED_CRON, "segment-speed refresh", async () => {
    await refreshSegmentSpeed(roleSql, () => new Date().toISOString(), { travelTimes });
  });
  coreLog.info(`[scheduler] registered segment-speed refresh (${SEGMENT_SPEED_CRON})`);
  jobs.push(segmentSpeedJob);

  if (travelTimes) {
    // A job of its own: matching a national table for the first time takes
    // several runs, and the measured speeds must not wait for any of them.
    const travelTimeJob = schedulerJob(TRAVEL_TIME_CRON, "travel-time matching", async () => {
      const { bound, matched, more } = await bindTravelTimeRoutes(maintenanceSql, () =>
        new Date().toISOString(),
      );
      if (bound > 0)
        coreLog.info(
          `[scheduler] travel-time matching: ${matched} of ${bound} routes matched` +
            (more ? ", more to do" : ""),
        );
    });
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

  const baselineJob = schedulerJob(BASELINE_CRON, "baseline derivation", async () => {
    for (const feed of plan.baseline) {
      if (feed.format !== "fintraffic-tms" || !hasCredentials(feed)) continue;
      const native = await runJob(jobDeps, { feed }, ({ fetch, commit }) =>
        updateFintrafficNativeBaselines(maintenanceSql, feed, {
          fetch,
          commit,
          now: () => new Date(),
          batchCap: 200,
        }),
      );
      if (native)
        coreLog.info(`[scheduler] fintraffic native baselines: ${native.updated} updated`);
    }
    const { upserted } = await deriveBaselines(maintenanceSql);
    coreLog.info(`[scheduler] baselines: upserted ${upserted}`);

    // Fills sensors that still lack any baseline (native/derived always win —
    // this only runs after both, so it never clobbers a better method). Off
    // unless the operator turned it on: the plan then names the sources.
    if (plan.maxspeedSources.length === 0) return;
    const osm = await runJob(jobDeps, { name: "@osm-maxspeed" }, ({ fetch, commit }) =>
      resolveOsmMaxspeed(maintenanceSql, plan.maxspeedSources, {
        fetch,
        commit,
        now: () => new Date().toISOString(),
        batchCap: 200,
        overpassUrl,
      }),
    );
    if (osm) coreLog.info(`[scheduler] osm-maxspeed fallback: ${osm.updated} baseline(s)`);
  });
  coreLog.info(`[scheduler] registered nightly baseline derivation (${BASELINE_CRON})`);
  jobs.push(baselineJob);

  const { archiveCron, segmentProfileCron, segmentCron, afterRebuild } = primarySchedules();
  if (archiveCron) {
    const archiveJob = schedulerJob(archiveCron, "archive build", async () => {
      // buildDailyArchive is itself best-effort (swallows an unwritable dir);
      // this guard covers a read/serialize failure so it never crashes cron.
      await buildDailyArchive(maintenanceSql);
    });
    coreLog.info(`[scheduler] registered nightly static-archive build (${archiveCron})`);
    jobs.push(archiveJob);
  } else {
    coreLog.info("[scheduler] nightly static-archive build disabled (ARCHIVE_CRON=off)");
  }

  const deriveProfiles = async () => {
    const { upserted } = await deriveSegmentProfiles(maintenanceSql, () =>
      new Date().toISOString(),
    );
    coreLog.info(`[scheduler] segment profiles: upserted ${upserted}`);
  };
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
    const segmentJob = schedulerJob(segmentCron, "segment rebuild", async () => {
      const counts = await runJob(jobDeps, { name: "@road-graph" }, ({ fetch, gate }) =>
        runSegmentRebuild(maintenanceSql, {
          fetch,
          gate,
          now: () => new Date().toISOString(),
          overpassUrl,
        }),
      );
      if (!counts) return;
      coreLog.info(
        `[scheduler] segment rebuild: imported ${counts.imported}, built ${counts.built}, ` +
          `encoded ${counts.encoded}, matched ${counts.matched}, rebound ${counts.rebound}`,
      );
      if (afterRebuild && counts.graphReady) await deriveProfiles();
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

  return stop;
}
