import type { ManagedScheduler } from "@openconditions/core/server";

/** Controls can wake a sleeping pull or ask for one more turn without overlapping data rounds. */
export function scheduleDataPull(
  scheduler: ManagedScheduler,
  name: string,
  work: () => Promise<number>,
  onError: (error: unknown) => void,
  initialDelay: number,
): () => void {
  let running = false;
  let again = false;
  const schedule = (wait: number) => scheduler.after(name, wait, round, { unref: true, onError });
  async function round() {
    if (scheduler.isClosed) return;
    if (running) {
      again = true;
      return;
    }
    running = true;
    let wait = 60_000;
    try {
      wait = await work();
    } finally {
      running = false;
      schedule(again ? 0 : wait);
      again = false;
    }
  }
  schedule(initialDelay);
  return () => {
    if (running) again = true;
    else schedule(0);
  };
}
