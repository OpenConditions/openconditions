import { join } from "node:path";
import { coreLog } from "@openconditions/core/server";
import { createFetchState, forgetAnswers } from "@openconditions/ingest-framework";
import { Cron } from "croner";
import type postgres from "postgres";
import { answerKeys, executionDigest, requestDigest } from "./acquisition/execution.js";
import { assertPermitted, type PermittedFeed } from "./acquisition/permit.js";
import type { Hold, HoldReason } from "./capacity/reservations.js";
import type { CredentialGap } from "./credentials/source.js";
import { factsOf } from "./domains.js";
import { feedCron } from "./feed-cron.js";
import type { FeedMetrics } from "./feed-metrics.js";
import { type BindingDrain, runFeedOnce } from "./feed-poll.js";
import type { FeedStatusStore } from "./feed-status.js";
import type { ImporterRunner } from "./importers/runner.js";
import { loadAcquisitionCache, saveAcquisitionCache } from "./pipeline/acquisition-cache.js";
import { discardRole } from "./pipeline/poll-schedule.js";
import { forgetReferences } from "./pipeline/reference.js";
import {
  acceptedRoles,
  createRoleState,
  type runSource as defaultRunSource,
  type RoleState,
  type RunDeps,
  type RunResult,
} from "./pipeline/run.js";
import { recordUnpolled } from "./pipeline/source-status.js";
import { keepingRaw } from "./raw/keeping.js";
import type { InFlight } from "./shutdown.js";

type Sql = postgres.Sql;

/** What every feed job shares. */
export interface FeedJobContext {
  sql: Sql;
  statusStore: FeedStatusStore;
  /** The run deps of every poll; each job adds its own role state. */
  deps: Omit<RunDeps, "roles" | "env" | "retired">;
  /** The deployment's settings; defaults to `process.env`. */
  env?: NodeJS.ProcessEnv;
  /** Why feeds, by id, have no credentials to go by now. */
  unprovided?: ReadonlyMap<string, CredentialGap>;
  /** Tracks each poll, so shutdown waits for one in flight. */
  inFlight?: Pick<InFlight, "track">;
  /** Where each poll asks for the binding queue to be drained. */
  bindingDrain?: Pick<BindingDrain, "request">;
  /** Where the feed's polls are measured. */
  metrics?: FeedMetrics;
  /**
   * Why the feed may not be polled now, for want of room, `bytes` of it where its last
   * poll did not fit; absent, it always may.
   */
  held?: (bytes: number, feed: PermittedFeed) => Hold | undefined;
  /** Overridable poll runner for unit tests. */
  runSource?: typeof defaultRunSource;
}

/** What earlier polls of a feed left in memory, and what was asked for it. */
export interface FeedMemory {
  roles: RoleState;
  requests: Readonly<Record<string, string>>;
}

/**
 * What of a feed's memory another reading of it may go on with: what was
 * fetched, unless it answers other requests or came to another account. What a
 * replaced reader, or a narrower selection, made of it names them itself
 * (`readerOf`), and is made anew.
 */
function carriedOver(
  memory: FeedMemory,
  feed: PermittedFeed,
  state: RunDeps["fetchState"],
): RoleState {
  const current = answerKeys(feed);
  for (const [role, key] of Object.entries(memory.requests)) {
    if (key === current[role]) continue;
    discardRole(memory.roles, role);
    forgetAnswers(feed.id, state, role);
  }
  return memory.roles;
}

/**
 * One feed's polls: a `croner` timer on the feed's cadence and a single-flight
 * flag, so there is one timer and one poll of it at a time, and the feed's
 * role state, so each poll fetches only the endpoints that are due. Both outlive
 * a change of the feed: {@link adopt} moves the timer and keeps what still stands.
 */
export class FeedJob {
  #feed: PermittedFeed;
  #importers: ImporterRunner | undefined;
  #cron: Cron;
  #expression: string;
  #roles: RoleState;
  #fetchState: RunDeps["fetchState"];
  #cacheGeneration: string | null | undefined;
  #running = false;
  /** Ticks passed while there was no room for a poll, or for what it fetched. */
  #heldTicks = 0;
  /** The bytes the last poll had no room for; 0 when that was not about its size. */
  #heldBytes = 0;
  #heldFor: HoldReason | undefined;
  #qualificationHold: Hold | undefined;
  #ended = new AbortController();
  /** What the next poll goes on from, where the feed is read another way since the last one. */
  #moved: FeedMemory | undefined;
  readonly #ctx: FeedJobContext;
  readonly #env: NodeJS.ProcessEnv;

  constructor(feed: PermittedFeed, ctx: FeedJobContext, memory?: FeedMemory) {
    this.#feed = feed;
    this.#ctx = ctx;
    this.#env = ctx.env ?? process.env;
    this.#importers = ctx.deps.importers;
    this.#fetchState = ctx.deps.fetchState;
    this.#roles = memory ? carriedOver(memory, feed, this.#fetchState) : createRoleState();
    this.#expression = feedCron(feed.id, feed.cadenceSec, feed.product);
    this.#cron = this.#timer();
    ctx.metrics?.schedule(feed);
    this.#say("registered");
  }

  get feed(): PermittedFeed {
    return this.#feed;
  }

  #say(what: string): void {
    const { domain, id, cadenceSec } = this.#feed;
    coreLog.info(`[scheduler] ${what} ${domain}/${id} every ${cadenceSec}s (${this.#expression})`);
  }

  #timer(): Cron {
    return new Cron(this.#expression, { catch: true }, () => {
      const work = this.#poll();
      return this.#ctx.inFlight?.track(work) ?? work;
    });
  }

  /**
   * Takes the feed up as it is committed now. Read as before, its poll
   * under way finishes at the interval it began with, and only the timer moves.
   * Read another way, that poll ends without effect, and the next one starts
   * from what it may still go on with.
   */
  adopt(feed: PermittedFeed, importers?: ImporterRunner): void {
    const before = this.#feed;
    this.#feed = feed;
    this.#qualificationHold = undefined;
    this.#importers = importers ?? this.#importers;
    if (executionDigest(before) !== executionDigest(feed)) {
      forgetReferences(before.id);
      // A second change before the next poll still counts from what was read last.
      this.#moved ??= this.#memory(before);
      this.#ended.abort(new Error(`${feed.id} is read another way now`));
      this.#ended = new AbortController();
      // Read another way, it may take less.
      this.#heldBytes = 0;
      this.#say("replaced");
    }
    const expression = feedCron(feed.id, feed.cadenceSec, feed.product);
    if (expression === this.#expression) return;
    // The old timer goes before the new one is there: the feed never has two.
    this.#cron.stop();
    this.#expression = expression;
    this.#cron = this.#timer();
    this.#say("moved");
  }

  #memory(feed: PermittedFeed): FeedMemory {
    return { roles: this.#roles, requests: answerKeys(feed) };
  }

  /** Ends the feed's work here, a poll under way included, and hands out what it knew. */
  retire(why: string): FeedMemory {
    this.stop();
    forgetReferences(this.#feed.id);
    this.#ended.abort(new Error(`${this.#feed.id} ${why}`));
    this.#ctx.metrics?.unschedule(this.#feed);
    return this.#moved ?? this.#memory(this.#feed);
  }

  /** Stops the timer; a poll under way goes on. */
  stop(): void {
    this.#cron.stop();
  }

  isStopped(): boolean {
    return this.#cron.isStopped();
  }

  nextRun(from?: Date): Date | null {
    return this.#cron.nextRun(from);
  }

  nextRuns(count: number, from?: Date): Date[] {
    return this.#cron.nextRuns(count, from);
  }

  /** Polls now, as the timer would. */
  async trigger(): Promise<void> {
    await this.#cron.trigger();
  }

  async #poll(): Promise<void> {
    const feed = this.#feed;
    const { sql, metrics, statusStore, bindingDrain, runSource } = this.#ctx;
    const { owner } = this.#ctx.deps.authority;
    if (this.#running) {
      coreLog.debug(`[scheduler] ${feed.id}: skipping (previous run still active)`);
      metrics?.skip(feed, "skipped_overlap");
      void recordUnpolled(sql, owner, feed.id, {
        freshnessWindowSec: feed.freshnessWindowSec,
        outcome: "skipped_overlap",
      }).catch((err) => coreLog.error(`[scheduler] ${feed.id}: overlap status failed`, err));
      return;
    }
    const held = this.#qualificationHold ?? this.#ctx.held?.(this.#heldBytes, this.feed);
    if (held !== undefined) return this.#hold(feed, held);
    this.#heldTicks = 0;
    this.#heldBytes = 0;
    this.#running = true;
    const retired = this.#ended.signal;
    let result: RunResult | undefined;
    try {
      // Only now: the poll before this one may have been writing to it until it ended.
      if (this.#moved !== undefined) {
        this.#roles = carriedOver(this.#moved, feed, this.#fetchState);
        this.#moved = undefined;
      }
      await this.#loadCache(feed);
      const deps: RunDeps = {
        ...this.#ctx.deps,
        ...(this.#fetchState ? { fetchState: this.#fetchState } : {}),
        ...(this.#importers ? { importers: this.#importers } : {}),
        env: this.#env,
        roles: this.#roles,
        scheduled: true,
        retired,
      };
      result = await runFeedOnce(feed, deps, statusStore, {
        ...(bindingDrain ? { bindingDrain } : {}),
        ...(metrics ? { metrics } : {}),
        ...(runSource ? { runSource } : {}),
      });
      if (result?.held !== undefined && !retired.aborted) {
        this.#heldTicks = 1;
        this.#heldBytes = result.held.bytes;
        this.#heldFor = result.held.reason;
        if (result.held.qualification && this.#feed === feed)
          this.#qualificationHold = {
            reason: result.held.reason,
            message: result.error ?? "held: storage qualification",
          };
      }
    } finally {
      // A poll that lost its authority or never came to an end leaves nothing behind, on disk neither.
      if (result !== undefined && !result.superseded && !retired.aborted) {
        await this.#saveCache(feed);
      }
      this.#running = false;
    }
  }

  /** Whether ticks passed without a poll for want of room, which one of its own then makes up for. */
  get waitsForRoom(): boolean {
    return this.#heldTicks > 0;
  }

  /** Whether it waited for room and there is enough now. */
  get hasRoomAgain(): boolean {
    return (
      this.waitsForRoom &&
      !this.#qualificationHold &&
      this.#ctx.held?.(this.#heldBytes, this.feed) === undefined
    );
  }

  /** Says once for each reason that the feed stands still: a row for every tick would take the room that is missing. */
  async #hold(feed: PermittedFeed, { reason, message }: Hold): Promise<void> {
    const { sql, metrics, statusStore, deps } = this.#ctx;
    metrics?.skip(feed, "held");
    this.#heldTicks += 1;
    if (this.#heldTicks > 1 && this.#heldFor === reason) return;
    this.#heldFor = reason;
    coreLog.error(`[scheduler] ${feed.id}: ${message}`);
    statusStore.recordError(feed.id, new Date().toISOString(), message);
    await recordUnpolled(sql, deps.authority.owner, feed.id, {
      freshnessWindowSec: feed.freshnessWindowSec,
      outcome: "held",
      held: reason,
      error: message,
    }).catch((err) => coreLog.error(`[scheduler] ${feed.id}: hold status failed`, err));
  }

  #cachePath(feed: PermittedFeed, generation: string | null): string {
    return join(
      this.#env["OPENCONDITIONS_RAW_DIR"] || "./data/raw",
      "acquisition",
      `${feed.id}.cache${generation ? `.${generation}` : ""}`,
    );
  }

  async #loadCache(feed: PermittedFeed): Promise<void> {
    if (factsOf(feed).retention.acquisition !== "disk") return;
    const allowed = await keepingRaw(this.#ctx.sql, feed.id, async ({ cacheGeneration }) => {
      if (this.#cacheGeneration === cacheGeneration) return true;
      const cache = await loadAcquisitionCache(
        this.#cachePath(feed, cacheGeneration),
        requestDigest(feed),
      );
      this.#fetchState = cache?.state ?? createFetchState();
      if (cacheGeneration || cache) this.#roles = { ...createRoleState(), ...cache?.roles };
      // Previous process starts may still occupy the shared IP's request window.
      this.#fetchState.pacers.set(feed.id, {
        starts: Array.from({ length: feed.requestLimits?.perMinute ?? 1 }, () => Date.now()),
        turn: Promise.resolve(),
      });
      this.#cacheGeneration = cacheGeneration;
      return true;
    });
    if (!allowed && this.#cacheGeneration !== undefined) {
      this.#cacheGeneration = undefined;
      this.#fetchState = createFetchState();
      this.#roles = createRoleState();
    }
  }

  async #saveCache(feed: PermittedFeed): Promise<void> {
    if (factsOf(feed).retention.acquisition !== "disk" || this.#fetchState === undefined) return;
    const state = this.#fetchState;
    await keepingRaw(this.#ctx.sql, feed.id, async ({ cacheGeneration }) => {
      if (this.#cacheGeneration !== cacheGeneration) return;
      await saveAcquisitionCache(
        this.#cachePath(feed, cacheGeneration),
        requestDigest(feed),
        acceptedRoles(this.#roles),
        state,
      );
    }).catch((error) => coreLog.error(`[scheduler] ${feed.id}: cache write failed`, error));
  }
}

/**
 * Starts one feed's job. A feed without the credentials it needs gets none (not
 * an error): its status says what it lacks, and it starts once it has them. An on-demand feed is never polled: a read fetches the cells it needs.
 */
export function scheduleFeed(
  feed: PermittedFeed,
  ctx: FeedJobContext,
  memory?: FeedMemory,
): FeedJob | undefined {
  assertPermitted(feed);
  if (feed.accessMode === "on_demand") return undefined;
  if (feed.disabled) return undefined;
  const gap = ctx.unprovided?.get(feed.id);
  if (gap === undefined) return new FeedJob(feed, ctx, memory);
  coreLog.warn(`[scheduler] ${feed.domain}/${feed.id}: not polled: ${gap.message}`);
  void recordUnpolled(ctx.sql, ctx.deps.authority.owner, feed.id, {
    freshnessWindowSec: feed.freshnessWindowSec,
    outcome: "missing_configuration",
    error: gap.message,
  }).catch((err) => coreLog.error(`[scheduler] ${feed.id}: status write failed`, err));
  return undefined;
}
