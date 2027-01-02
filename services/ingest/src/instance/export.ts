import { reviewOf } from "../acquisition/review.js";
import type { Basis } from "./basis.js";
import { type ConfigurationFile, DEFAULT_SETTINGS } from "./configuration.js";

/**
 * The instance's configuration as a file. It holds the choices, no
 * credential and nothing that was collected. A review in it names this instance, so
 * another one that is given the file still has every feed reviewed there.
 */
export function exportOf(
  instanceId: string,
  { configuration, installed, stored }: Pick<Basis, "configuration" | "installed" | "stored">,
): ConfigurationFile {
  const feeds = [...configuration.feeds].map(
    ([id, settings]): [string, ConfigurationFile["feeds"][string]] => {
      const { role, paused, cadence, options } = settings;
      const approval = stored.approvals.get(id);
      return [
        id,
        {
          ...(role === DEFAULT_SETTINGS.role ? {} : { role }),
          ...(paused ? { paused } : {}),
          ...(Object.keys(cadence).length > 0 ? { cadence: { ...cadence } } : {}),
          ...(Object.keys(options).length > 0 ? { options } : {}),
          ...(approval?.review ? { review: reviewOf(approval.epoch, approval.review) } : {}),
        },
      ];
    },
  );
  return {
    format: "openconditions-configuration/1",
    instance: instanceId,
    ...(installed
      ? {
          release: {
            digest: installed.release.digest,
            sequence: installed.release.manifest.sequence,
            pinned: configuration.pinned,
          },
        }
      : {}),
    feeds: Object.fromEntries(feeds),
    ...(configuration.local.size > 0
      ? {
          local: [...configuration.local.values()].map(({ domain, region, definition }) => ({
            domain,
            region,
            definition: definition as Record<string, unknown>,
          })),
        }
      : {}),
    ...(Object.keys(configuration.capacity).length > 0 ? { capacity: configuration.capacity } : {}),
  };
}
