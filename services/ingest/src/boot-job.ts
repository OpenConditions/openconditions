import type { BackgroundJob } from "./shutdown.js";

/** Name at most ten outdated sources in a boot job's start line. */
export function listedSources(sources: readonly string[]): string {
  const listed = sources.slice(0, 10);
  const more = sources.length - listed.length;
  if (more > 0) listed.push(`+${more} more`);
  return listed.join(", ");
}

interface BootProgress {
  signal: AbortSignal;
  progress(message: string): void;
  elapsed(): number;
}

/** Each resumable boot job has its own shutdown signal and progress clock. */
export function startBootJob(
  name: string,
  log: Pick<Console, "info" | "error">,
  run: (job: BootProgress) => Promise<void>,
): BackgroundJob {
  const stop = new AbortController();
  const started = Date.now();
  let logged = 0;
  const done = run({
    signal: stop.signal,
    progress(message) {
      const now = Date.now();
      if (now - logged < 30_000) return;
      logged = now;
      log.info(`[ingest] ${name}: ${message}`);
    },
    elapsed: () => Math.round((Date.now() - started) / 1000),
  }).catch((err: unknown) => {
    if (stop.signal.aborted) {
      log.info(
        `[ingest] ${name} stopped at shutdown; the next boot resumes it:`,
        (err as Error)?.message ?? err,
      );
    } else {
      log.error(`[ingest] ${name} failed; the next boot resumes it:`, err);
    }
  });
  return { stop: () => stop.abort(), done };
}
