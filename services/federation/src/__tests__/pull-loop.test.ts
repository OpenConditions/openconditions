import { createManagedScheduler } from "@openconditions/core/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { startPullLoop } from "../pull-loop.js";

describe("startPullLoop", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("reports rejected signing-key load or pull errors on both periodic ticks and continuations", async () => {
    const scheduler = createManagedScheduler();
    const errors: unknown[] = [];
    const periodicError = new Error("signing key load failed on periodic tick");
    const continuationError = new Error("signing key load failed on continuation");
    let runs = 0;

    startPullLoop({
      scheduler,
      intervalMs: 1_000,
      runCycle: async () => {
        runs += 1;
        if (runs === 1) throw periodicError;
        if (runs === 2) return true; // schedule immediate continuation
        if (runs === 3) throw continuationError; // continuation fails
        return false;
      },
      onError: (err) => errors.push(err),
    });

    // Tick 1: rejects, reported to onError rather than silently swallowed.
    await vi.advanceTimersByTimeAsync(1_000);
    expect(runs).toBe(1);
    expect(errors).toEqual([periodicError]);

    // Tick 2: returns true -> schedules immediate 0ms continuation (run 3) which rejects
    // and must also be routed to onError (never an unhandled rejection).
    await vi.advanceTimersByTimeAsync(1_000);
    await vi.advanceTimersByTimeAsync(1);
    expect(runs).toBe(3);
    expect(errors).toEqual([periodicError, continuationError]);

    // Tick 3: loop remains healthy after both failures.
    await vi.advanceTimersByTimeAsync(999);
    expect(runs).toBe(4);
    expect(errors).toEqual([periodicError, continuationError]);

    scheduler.close();
  });

  it("cancels a queued immediate continuation when scheduler.close() runs before it executes", async () => {
    const scheduler = createManagedScheduler();
    const afterSpy = vi.spyOn(scheduler, "after");
    const errors: unknown[] = [];
    let runs = 0;
    let releaseFirstCycle!: () => void;

    startPullLoop({
      scheduler,
      intervalMs: 1_000,
      runCycle: async () => {
        runs += 1;
        if (runs === 1) {
          await new Promise<void>((resolve) => {
            releaseFirstCycle = resolve;
          });
          return true; // requests immediate continuation via scheduler.after(0, ...)
        }
        return false;
      },
      onError: (err) => errors.push(err),
    });

    // Start tick 1; it stays in flight until we release it.
    await vi.advanceTimersByTimeAsync(1_000);
    expect(runs).toBe(1);

    // Finish tick 1 (schedules `after("pull-continue", 0, ...)`), then close
    // BEFORE the 0ms continuation timer fires.
    releaseFirstCycle();
    await Promise.resolve();
    await Promise.resolve();
    expect(afterSpy).toHaveBeenCalledWith("pull-continue", 0, expect.any(Function), {
      onError: expect.any(Function),
    });
    scheduler.close();

    // Advance well past both 0ms continuation and periodic intervals.
    await vi.advanceTimersByTimeAsync(5_000);
    expect(runs).toBe(1);
    expect(errors).toEqual([]);
  });

  it("does not schedule a continuation when scheduler.close() happens while a cycle is in flight", async () => {
    const scheduler = createManagedScheduler();
    const afterSpy = vi.spyOn(scheduler, "after");
    let runs = 0;
    let releaseCycle!: () => void;

    startPullLoop({
      scheduler,
      intervalMs: 1_000,
      runCycle: async () => {
        runs += 1;
        await new Promise<void>((resolve) => {
          releaseCycle = resolve;
        });
        return true;
      },
      onError: () => {},
    });

    await vi.advanceTimersByTimeAsync(1_000);
    expect(runs).toBe(1);

    scheduler.close();
    releaseCycle();
    await vi.advanceTimersByTimeAsync(5_000);

    expect(runs).toBe(1);
    expect(afterSpy).not.toHaveBeenCalled();
  });

  it("does not schedule a continuation when handle.cancel() happens while a cycle is in flight", async () => {
    const scheduler = createManagedScheduler();
    const afterSpy = vi.spyOn(scheduler, "after");
    let runs = 0;
    let releaseCycle!: () => void;

    const handle = startPullLoop({
      scheduler,
      intervalMs: 1_000,
      runCycle: async () => {
        runs += 1;
        await new Promise<void>((resolve) => {
          releaseCycle = resolve;
        });
        return true;
      },
      onError: () => {},
    });

    await vi.advanceTimersByTimeAsync(1_000);
    expect(runs).toBe(1);

    handle.cancel();
    releaseCycle();
    await vi.advanceTimersByTimeAsync(5_000);

    expect(runs).toBe(1);
    expect(afterSpy).not.toHaveBeenCalled();
  });

  it("enforces single-flight across periodic ticks and in-flight continuations", async () => {
    const scheduler = createManagedScheduler();
    let runs = 0;
    let active = 0;
    let maxActive = 0;
    let releaseContinuation!: () => void;

    startPullLoop({
      scheduler,
      intervalMs: 100,
      runCycle: async () => {
        runs += 1;
        active += 1;
        maxActive = Math.max(maxActive, active);
        try {
          if (runs === 1) return true; // trigger immediate continuation
          if (runs === 2) {
            await new Promise<void>((resolve) => {
              releaseContinuation = resolve;
            });
          }
          return false;
        } finally {
          active -= 1;
        }
      },
      onError: () => {},
    });

    // Tick 1 runs and schedules the 0ms continuation (run 2), which stays in flight.
    await vi.advanceTimersByTimeAsync(100);
    await vi.advanceTimersByTimeAsync(1);
    expect(runs).toBe(2);

    // Periodic ticks during the in-flight continuation must be skipped.
    await vi.advanceTimersByTimeAsync(350);
    expect(runs).toBe(2);
    expect(maxActive).toBe(1);

    releaseContinuation();
    await Promise.resolve();
    await Promise.resolve();

    await vi.advanceTimersByTimeAsync(100);
    expect(runs).toBe(3);
    expect(maxActive).toBe(1);

    scheduler.close();
  });
});
