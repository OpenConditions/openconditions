import { createManagedScheduler } from "@openconditions/core/server";
import { expect, it } from "vitest";
import { scheduleDataPull } from "../pull-timer.js";

function signal() {
  let resolve!: () => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<void>((ready, failed) => {
    resolve = ready;
    reject = failed;
  });
  return { promise, resolve, reject };
}
it("wakes a sleeping data timer and coalesces changes while a round is running", async () => {
  const scheduler = createManagedScheduler();
  const started = signal();
  const resume = signal();
  const next = signal();
  let active = 0,
    peak = 0,
    calls = 0;
  try {
    const wake = scheduleDataPull(
      scheduler,
      "pull",
      async () => {
        peak = Math.max(peak, ++active);
        if (++calls === 1) {
          started.resolve();
          await resume.promise;
        } else next.resolve();
        active--;
        return 600_000;
      },
      next.reject,
      600_000,
    );
    wake();
    await started.promise;
    wake();
    wake();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(calls).toBe(1);
    resume.resolve();
    await next.promise;
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect([calls, peak]).toEqual([2, 1]);
  } finally {
    resume.resolve();
    scheduler.close();
  }
}, 2000);
