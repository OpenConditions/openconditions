import { coreLog } from "@openconditions/core/server";
import type { UnlicensedSource } from "@openconditions/importer-contract";

/** The licence text each source of a feed was last logged with. */
const logged = new Map<string, string | undefined>();

/**
 * Logs the sources of an aggregator a decode left out for their licence: each
 * once, and again when its text changes. The feed's status keeps them all.
 */
export function logUnlicensed(
  feedId: string,
  sources: readonly UnlicensedSource[] | undefined,
): void {
  for (const { source, license } of sources ?? []) {
    const key = JSON.stringify([feedId, source]);
    if (logged.has(key) && logged.get(key) === license) continue;
    logged.set(key, license);
    const why =
      license === undefined
        ? "it states no licence"
        : `its licence ${JSON.stringify(license)} is not known to let others pass them on and use them commercially`;
    coreLog.warn(
      `[ingest] ${feedId}: the records of ${JSON.stringify(source)} are left out: ${why}`,
    );
  }
}
