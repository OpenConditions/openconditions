import { coreLog } from "@openconditions/core/server";

/**
 * A job that never overlaps itself: a run still going when the next is due
 * is skipped, and a failure is logged, never thrown into the scheduler.
 */
export function singleFlight(name: string, run: () => Promise<void>): () => Promise<void> {
  let running = false;
  return async () => {
    if (running) return;
    running = true;
    try {
      await run();
    } catch (err) {
      coreLog.error(`${name} failed`, err);
    } finally {
      running = false;
    }
  };
}
