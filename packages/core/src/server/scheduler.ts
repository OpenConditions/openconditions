import { coreLog } from "../diagnostics/coreLog.js";

/**
 * Managed timer scheduler for long-running services.
 *
 * Centralizes periodic (`every`) and one-shot (`after`) background jobs with:
 * - Default single-flight overlap protection (`singleFlight: true`)
 * - Automatic replacement of same-named pending `after()` timers (preventing
 *   leaked retry timers)
 * - Shared `AbortSignal` cancellation and guaranteed timer cleanup on `close()`,
 *   refusing any new schedules once closed.
 */

export interface PeriodicTaskOptions {
  /** Skip a tick if the previous execution is still running. Defaults to `true`. */
  singleFlight?: boolean;
  /** Call `.unref()` on the underlying timer so it does not keep Node alive. */
  unref?: boolean;
  /** Called if the task throws or rejects. Defaults to logging via `coreLog.error`. */
  onError?: (error: unknown) => void;
}

export interface DelayedTaskOptions {
  /** Call `.unref()` on the underlying timer so it does not keep Node alive. */
  unref?: boolean;
  /** Called if the task throws or rejects. Defaults to logging via `coreLog.error`. */
  onError?: (error: unknown) => void;
}

export interface ScheduledTaskHandle {
  cancel(): void;
}

interface PendingTimeout {
  handle: ReturnType<typeof setTimeout>;
  cancel(): void;
}

export class ManagedScheduler {
  private readonly controller = new AbortController();
  private readonly intervals = new Set<ReturnType<typeof setInterval>>();
  private readonly timeouts = new Map<string, PendingTimeout>();
  private closed = false;

  get signal(): AbortSignal {
    return this.controller.signal;
  }

  get isClosed(): boolean {
    return this.closed;
  }

  private reportError(name: string, error: unknown, onError?: (error: unknown) => void): void {
    if (onError !== undefined) {
      onError(error);
    } else {
      coreLog.error(`[scheduler] task "${name}" failed:`, error);
    }
  }

  /**
   * Schedule a recurring background task. Every handle is cleared on `close()`.
   */
  every(
    name: string,
    intervalMs: number,
    task: (signal: AbortSignal) => void | Promise<void>,
    options: PeriodicTaskOptions = {},
  ): ScheduledTaskHandle {
    if (this.closed) return { cancel() {} };
    const singleFlight = options.singleFlight ?? true;
    let running = false;
    let cancelled = false;

    const invoke = () => {
      if (this.closed || cancelled) return;
      if (singleFlight && running) return;
      running = true;
      void Promise.resolve()
        .then(() => {
          if (this.closed || cancelled) return;
          return task(this.controller.signal);
        })
        .catch((error: unknown) => {
          this.reportError(name, error, options.onError);
        })
        .finally(() => {
          running = false;
        });
    };

    const handle = setInterval(invoke, intervalMs);
    if (options.unref) handle.unref();
    this.intervals.add(handle);

    return {
      cancel: () => {
        cancelled = true;
        clearInterval(handle);
        this.intervals.delete(handle);
      },
    };
  }

  /**
   * Schedule a named one-shot delayed task. Calling `after()` again with the
   * same `name` cancels the previous pending timer first. No-op after `close()`.
   */
  after(
    name: string,
    delayMs: number,
    task: (signal: AbortSignal) => void | Promise<void>,
    options: DelayedTaskOptions = {},
  ): ScheduledTaskHandle {
    if (this.closed) return { cancel() {} };
    this.timeouts.get(name)?.cancel();

    let cancelled = false;
    const entry: PendingTimeout = {
      handle: undefined as unknown as ReturnType<typeof setTimeout>,
      cancel: () => {
        cancelled = true;
        clearTimeout(entry.handle);
        if (this.timeouts.get(name) === entry) {
          this.timeouts.delete(name);
        }
      },
    };

    entry.handle = setTimeout(() => {
      if (this.timeouts.get(name) === entry) {
        this.timeouts.delete(name);
      }
      if (this.closed || cancelled) return;
      void Promise.resolve()
        .then(() => {
          if (this.closed || cancelled) return;
          return task(this.controller.signal);
        })
        .catch((error: unknown) => {
          this.reportError(name, error, options.onError);
        });
    }, delayMs);
    if (options.unref) entry.handle.unref();
    this.timeouts.set(name, entry);

    return { cancel: entry.cancel };
  }

  /**
   * Cancel a pending named one-shot task if one is scheduled.
   */
  cancelAfter(name: string): void {
    this.timeouts.get(name)?.cancel();
  }

  /**
   * Stop all scheduled intervals and timeouts and abort `signal`. Idempotent.
   */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.controller.abort(new Error("scheduler closed"));
    for (const handle of this.intervals) clearInterval(handle);
    this.intervals.clear();
    for (const entry of this.timeouts.values()) entry.cancel();
    this.timeouts.clear();
  }
}

export function createManagedScheduler(): ManagedScheduler {
  return new ManagedScheduler();
}
