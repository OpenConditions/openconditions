import type { OutdatedRefreshCounts, OutdatedRefreshOptions } from "@openconditions/storage";
import { listedSources, startBootJob } from "./boot-job.js";
import type { BackgroundJob } from "./shutdown.js";

/** The refresh the boot runs, given its stop signal and progress callbacks. */
export type OutdatedRefresh = (
  opts: Pick<OutdatedRefreshOptions, "signal" | "onStart" | "onBatch">,
) => Promise<OutdatedRefreshCounts>;

/**
 * Runs the boot's refresh of outdated fusions (`refreshOutdatedFusions`) in
 * the background and logs it: the outdated sources (the first ten) and how
 * many canonical features they touch, progress at most every 30 s, then the
 * outcome; nothing when no canonical feature needs refreshing. A
 * failure is logged, not thrown: the service keeps serving, the read-time
 * check on `fused_sources` keeps withholding a public fused reading a
 * now-restricted source contributed to, and the next boot resumes where this
 * one left off.
 */
export function startFusedRefresh(
  refresh: OutdatedRefresh,
  log: Pick<Console, "info" | "error"> = console,
): BackgroundJob {
  return startBootJob("fusion refresh", log, async ({ signal, progress, elapsed }) => {
    const c = await refresh({
      signal,
      onStart: ({ sources, total }) => {
        if (total === 0) return;
        log.info(
          `[ingest] fusions outdated for ${sources.length} source(s) ` +
            `(${listedSources(sources)}): ` +
            `refreshing ${total} canonical feature(s)`,
        );
      },
      onBatch: ({ done, total }) => {
        progress(`${done}/${total} canonical features`);
      },
    });
    if (c.total === 0) return;
    const outcome = c.settled.length < c.sources.length ? "stopped" : "done";
    log.info(
      `[ingest] fusion refresh ${outcome} in ${elapsed()}s: ` +
        `${c.features}/${c.total} canonical features, ${c.written} written, ` +
        `${c.unchanged} unchanged, ${c.deleted} deleted; ` +
        `${c.settled.length}/${c.sources.length} source(s) settled`,
    );
  });
}
