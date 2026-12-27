import { type BackgroundJob, shutdown } from "../../shutdown.js";

/** Start a real job, wait until its batch is running, and let shutdown exhaust its budget. */
export async function interruptBatch(start: (batch: () => Promise<void>) => BackgroundJob) {
  let ended = false;
  let batchStarted!: () => void;
  const inBatch = new Promise<void>((resolve) => {
    batchStarted = resolve;
  });
  const job = start(async () => {
    batchStarted();
    await new Promise((resolve) => setTimeout(resolve, 100));
    if (ended) throw new Error("write CONNECTION_ENDED");
  });
  await inBatch;
  await shutdown({
    stop: [],
    background: [job],
    app: { close: async () => undefined },
    databases: [
      {
        end: async () => {
          ended = true;
        },
      },
    ],
    budgetMs: 10,
  });
  await job.done;
}
