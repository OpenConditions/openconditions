import { coreLog } from "@openconditions/core/server";
import { type CatalogFeed, NO_CREDENTIALS } from "@openconditions/ingest-framework";
import { feedErrorMessage } from "./feed-error.js";
import type { FeedMetrics } from "./feed-metrics.js";
import type { FeedStatusStore } from "./feed-status.js";
import { runSource as defaultRunSource, type RunDeps, type RunResult } from "./pipeline/run.js";
import type { InFlight } from "./shutdown.js";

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
      const message = feedErrorMessage(src, result.error, deps.credentials ?? NO_CREDENTIALS);
      coreLog.error(`[scheduler] ${src.id}: ${message}`);
      statusStore.recordError(src.id, now(), message);
    } else {
      statusStore.recordSuccess(src.id, now(), result.count, result.durationMs, result.skipped);
    }
    // Flow feeds derive congestion situations too, so every poll may have queued work.
    o.bindingDrain?.request();
    return result;
  } catch (err) {
    const message = feedErrorMessage(src, err, deps.credentials ?? NO_CREDENTIALS);
    finishPoll?.({ error: message });
    coreLog.error(`[scheduler] ${src.id}: ${message}`);
    statusStore.recordError(src.id, now(), message);
    return undefined;
  }
}
