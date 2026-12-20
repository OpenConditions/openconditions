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
  /** Called if the task throws or rejects. */
  onError?: (error: unknown) => void;
}

export interface DelayedTaskOptions {
  /** Call `.unref()` on the underlying timer so it does not keep Node alive. */
  unref?: boolean;
  /** Called if the task throws or rejects. */
  onError?: (error: unknown) => void;
}

export interface ScheduledTaskHandle {
  cancel(): void;
}

export class ManagedScheduler {
  private readonly controller = new AbortController();
  private readonly intervals = new Set<ReturnType<typeof setInterval>>();
  private readonly timeouts = new Map<string, ReturnType<typeof setTimeout>>();
  private closed = false;

  get signal(): AbortSignal {
    return this.controller.signal;
  }

  get isClosed(): boolean {
    return this.closed;
  }

  /**
   * Schedule a recurring background task. Every handle is cleared on `close()`.
   */
  every(
    _name: string,
    intervalMs: number,
    task: (signal: AbortSignal) => void | Promise<void>,
    options: PeriodicTaskOptions = {},
  ): ScheduledTaskHandle {
    if (this.closed) return { cancel() {} };
    const singleFlight = options.singleFlight ?? true;
    let running = false;

    const invoke = () => {
      if (this.closed) return;
      if (singleFlight && running) return;
      running = true;
      void Promise.resolve()
        .then(() => task(this.controller.signal))
        .catch((error: unknown) => {
          options.onError?.(error);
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
    const existing = this.timeouts.get(name);
    if (existing !== undefined) clearTimeout(existing);

    const handle = setTimeout(() => {
      this.timeouts.delete(name);
      if (this.closed) return;
      void Promise.resolve()
        .then(() => task(this.controller.signal))
        .catch((error: unknown) => {
          options.onError?.(error);
        });
    }, delayMs);
    if (options.unref) handle.unref();
    this.timeouts.set(name, handle);

    return {
      cancel: () => {
        if (this.timeouts.get(name) === handle) {
          clearTimeout(handle);
          this.timeouts.delete(name);
        }
      },
    };
  }

  /**
   * Cancel a pending named one-shot task if one is scheduled.
   */
  cancelAfter(name: string): void {
    const existing = this.timeouts.get(name);
    if (existing !== undefined) {
      clearTimeout(existing);
      this.timeouts.delete(name);
    }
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
    for (const handle of this.timeouts.values()) clearTimeout(handle);
    this.timeouts.clear();
  }
}

export function createManagedScheduler(): ManagedScheduler {
  return new ManagedScheduler();
}
