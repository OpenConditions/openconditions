import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { coreLog } from "../diagnostics/coreLog.js";
import { createManagedScheduler } from "../server/scheduler.js";

describe("ManagedScheduler", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("enforces single-flight overlap prevention on periodic tasks by default", async () => {
    const scheduler = createManagedScheduler();
    let release!: () => void;
    let runs = 0;

    scheduler.every("tick", 100, async () => {
      runs += 1;
      await new Promise<void>((resolve) => {
        release = resolve;
      });
    });

    await vi.advanceTimersByTimeAsync(100);
    expect(runs).toBe(1);

    // Still in flight — next two ticks must be skipped.
    await vi.advanceTimersByTimeAsync(250);
    expect(runs).toBe(1);

    release();
    await Promise.resolve();
    await Promise.resolve();

    await vi.advanceTimersByTimeAsync(100);
    expect(runs).toBe(2);

    scheduler.close();
  });

  it("replaces previous pending after() timer with the same name and cancels all on close()", async () => {
    const scheduler = createManagedScheduler();
    const calls: string[] = [];

    scheduler.after("seed", 500, () => {
      calls.push("first");
    });
    scheduler.after("seed", 500, () => {
      calls.push("second");
    });

    await vi.advanceTimersByTimeAsync(500);
    expect(calls).toEqual(["second"]);

    scheduler.after("retry", 100, () => {
      calls.push("should-not-run");
    });
    scheduler.every("poll", 50, () => {
      calls.push("poll-should-not-run");
    });

    scheduler.close();
    expect(scheduler.isClosed).toBe(true);
    expect(scheduler.signal.aborted).toBe(true);

    // Scheduling after close is a no-op.
    scheduler.after("late", 10, () => {
      calls.push("late");
    });
    scheduler.every("late-poll", 10, () => {
      calls.push("late-poll");
    });

    await vi.advanceTimersByTimeAsync(1000);
    expect(calls).toEqual(["second"]);
  });

  it("routes task rejections to onError without breaking subsequent ticks", async () => {
    const errorSpy = vi.spyOn(coreLog, "error").mockImplementation(() => {});
    const scheduler = createManagedScheduler();
    const errors: unknown[] = [];
    let count = 0;

    scheduler.every(
      "flaky",
      100,
      async () => {
        count += 1;
        if (count === 1) throw new Error("boom");
      },
      {
        onError: (err) => errors.push(err),
      },
    );

    await vi.advanceTimersByTimeAsync(200);
    expect(count).toBe(2);
    expect(errors).toHaveLength(1);
    expect(errorSpy).not.toHaveBeenCalled();
    scheduler.close();
  });

  it("logs task failures via coreLog.error when onError is omitted in every() and after()", async () => {
    const errorSpy = vi.spyOn(coreLog, "error").mockImplementation(() => {});
    const scheduler = createManagedScheduler();
    const periodicBoom = new Error("periodic failure");
    const delayedBoom = new Error("delayed failure");
    let periodicRuns = 0;

    scheduler.every("sync", 100, async () => {
      periodicRuns += 1;
      if (periodicRuns === 1) throw periodicBoom;
    });
    scheduler.after("retry", 50, () => {
      throw delayedBoom;
    });

    await vi.advanceTimersByTimeAsync(200);
    expect(periodicRuns).toBe(2);
    expect(errorSpy).toHaveBeenCalledTimes(2);
    expect(errorSpy).toHaveBeenNthCalledWith(1, '[scheduler] task "retry" failed:', delayedBoom);
    expect(errorSpy).toHaveBeenNthCalledWith(2, '[scheduler] task "sync" failed:', periodicBoom);
    scheduler.close();
  });

  it("cancels queued after(0, ...) tasks on close() before they execute", async () => {
    const scheduler = createManagedScheduler();
    const calls: string[] = [];

    scheduler.after("immediate-continuation", 0, () => {
      calls.push("ran");
    });

    scheduler.close();
    expect(scheduler.isClosed).toBe(true);

    await vi.advanceTimersByTimeAsync(100);
    expect(calls).toEqual([]);
  });
});
