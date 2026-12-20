import type { ManagedScheduler, ScheduledTaskHandle } from "@openconditions/core/server";

export interface PullLoopOptions {
  scheduler: ManagedScheduler;
  intervalMs: number;
  /**
   * Runs one pull cycle across configured peers and returns `true` when at
   * least one peer has more backlog to drain immediately.
   */
  runCycle: (signal: AbortSignal) => Promise<boolean>;
  /** Reports unexpected pull failures from both periodic ticks and continuations. */
  onError: (error: unknown) => void;
}

/**
 * Drives the federation pull loop on a {@link ManagedScheduler} through one
 * guarded, error-reporting execution path:
 * - Single-flight across both periodic ticks and immediate continuations.
 * - Checks `scheduler.isClosed` before starting work and queues immediate
 *   continuations via `scheduler.after("pull-continue", 0, ...)` so `close()`
 *   cancels queued continuations and prevents post-shutdown work.
 * - Routes errors from both periodic ticks and continuations to `onError`.
 */
export function startPullLoop(options: PullLoopOptions): ScheduledTaskHandle {
  const { scheduler, intervalMs, runCycle, onError } = options;
  let running = false;
  let cancelled = false;

  const run = async (signal: AbortSignal): Promise<void> => {
    if (cancelled || scheduler.isClosed || running) return;
    running = true;
    let again = false;
    try {
      again = await runCycle(signal);
    } finally {
      running = false;
    }
    if (again && !cancelled && !scheduler.isClosed) {
      scheduler.after("pull-continue", 0, run, { onError });
    }
  };

  const periodic = scheduler.every("pull", intervalMs, run, { onError });
  return {
    cancel() {
      cancelled = true;
      periodic.cancel();
      scheduler.cancelAfter("pull-continue");
    },
  };
}
