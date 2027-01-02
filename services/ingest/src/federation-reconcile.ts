import type {
  FederationReconcileCounts,
  FederationReconcileOptions,
} from "@openconditions/storage";
import { listedSources, startBootJob } from "./boot-job.js";
import type { BackgroundJob } from "./shutdown.js";

/** The reconcile the boot runs, given its stop signal and progress callbacks. */
export type FederationReconcile = (
  opts: Pick<FederationReconcileOptions, "signal" | "onStart" | "onBatch">,
) => Promise<FederationReconcileCounts>;

/**
 * Runs the boot's reconcile of the federation outbox (`reconcileFederation`)
 * in the background and logs it: the sources whose withholding from copies the
 * outbox does not reflect (the first ten), progress at most every 30 s, then
 * the outcome; nothing when every source is in sync. A failure is logged,
 * not thrown: the service keeps serving, the outbox keeps withholding a
 * now withheld source's earlier changes, and the next boot resumes where
 * this one left off.
 */
export function startFederationReconcile(
  reconcile: FederationReconcile,
  log: Pick<Console, "info" | "error"> = console,
): BackgroundJob {
  return startBootJob("federation reconcile", log, async ({ signal, progress, elapsed }) => {
    const c = await reconcile({
      signal,
      onStart: ({ sources }) => {
        if (sources.length === 0) return;
        log.info(
          `[ingest] federation outbox outdated for ${sources.length} source(s) ` +
            `(${listedSources(sources)}): reconciling`,
        );
      },
      onBatch: ({ source, journalled }) => {
        progress(`${journalled} entries journalled (${source})`);
      },
    });
    if (c.sources.length === 0) return;
    const outcome = c.settled.length < c.sources.length ? "stopped" : "done";
    log.info(
      `[ingest] federation reconcile ${outcome} in ${elapsed()}s: ` +
        `${c.journalled} entries journalled; ` +
        `${c.settled.length}/${c.sources.length} source(s) settled`,
    );
  });
}
