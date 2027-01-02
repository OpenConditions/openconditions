import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { historyDaysFromEnv, untilThrough } from "../record-jobs.js";

describe("historyDaysFromEnv", () => {
  it("keeps a week of history unless told otherwise", () => {
    expect(historyDaysFromEnv({})).toBe(7);
    expect(historyDaysFromEnv({ OPENCONDITIONS_HISTORY_DAYS: "" })).toBe(7);
    expect(historyDaysFromEnv({ OPENCONDITIONS_HISTORY_DAYS: "30" })).toBe(30);
  });

  it("ignores a value that is not a whole number of days", () => {
    expect(historyDaysFromEnv({ OPENCONDITIONS_HISTORY_DAYS: "0" })).toBe(7);
    expect(historyDaysFromEnv({ OPENCONDITIONS_HISTORY_DAYS: "2.5" })).toBe(7);
    expect(historyDaysFromEnv({ OPENCONDITIONS_HISTORY_DAYS: "forever" })).toBe(7);
  });
});

describe("untilThrough", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("looks again within half a minute, for as long as something is in the way", async () => {
    const at: number[] = [];
    const attempt = vi.fn(async () => at.push(Date.now()) === 4);
    const done = untilThrough("rollup", attempt, new AbortController().signal);
    await vi.advanceTimersByTimeAsync(90_000);
    await done;
    expect(attempt).toHaveBeenCalledTimes(4);
    const rests = at.slice(1).map((t, i) => t - at[i]!);
    for (const rest of rests) expect(rest).toBeGreaterThanOrEqual(13_000);
    for (const rest of rests) expect(rest).toBeLessThan(23_000);
    // Not the same rest each time: a poll that comes back every so often would be met again.
    expect(new Set(rests).size).toBeGreaterThan(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("ends with the job, and with its failure", async () => {
    const stop = new AbortController();
    const waiting = untilThrough("rollup", async () => false, stop.signal);
    await vi.advanceTimersByTimeAsync(5_000);
    stop.abort();
    await waiting;
    expect(vi.getTimerCount()).toBe(0);
    await expect(
      untilThrough("rollup", () => Promise.reject(new Error("database away")), stop.signal),
    ).resolves.toBeUndefined();
    await expect(
      untilThrough(
        "rollup",
        () => Promise.reject(new Error("database away")),
        new AbortController().signal,
      ),
    ).rejects.toThrow("database away");
  });
});
