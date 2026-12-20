import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createManagedScheduler } from "../server/scheduler.js";

describe("ManagedScheduler", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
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
    scheduler.close();
  });
});
