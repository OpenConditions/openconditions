/** Selections over a catalogue of a test's own, without a database. Test-only. */
import type { IngestRole } from "@openconditions/core/server";
import type { Catalog } from "@openconditions/ingest-framework";
import {
  type RequestedFeed,
  type ReviewableFeed,
  reviewableFeeds,
  type Selection,
  selectionOf,
} from "../../acquisition/selection.js";
import { DEFAULT_SETTINGS } from "../../instance/configuration.js";

/** What a test selects, and the deployment settings beside it. */
export interface Selecting {
  /** Comma-separated `id` or `id@review`, a review ending in `+retained` where it says so. */
  feeds?: string;
  /** The ids of those the heavy process polls. */
  worker?: string;
  role?: IngestRole;
  [setting: string]: string | undefined;
}

const listed = (value = "") =>
  value
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry !== "");

/** The selection these entries come to, each review accepted as it is written. */
export function selecting(catalog: Catalog, instanceId: string, given: Selecting): Selection {
  const { feeds, worker, role = "primary", ...env } = given;
  const heavy = new Set(listed(worker));
  const accepted = new Map(
    listed(feeds).map((entry): [string, RequestedFeed] => {
      const [id = "", written] = entry.split("@");
      if (written === undefined) return [id, { id }];
      const review = written.replace(/\+retained$/, "");
      return [id, { id, review, ...(review === written ? {} : { retained: true as const }) }];
    }),
  );
  return selectionOf({
    role,
    instanceId,
    catalog,
    env,
    configuration: {
      release: null,
      previousRelease: null,
      capacity: {},
      pinned: false,
      local: new Map(),
      feeds: new Map(
        [...accepted.keys()].map((id) => [
          id,
          { ...DEFAULT_SETTINGS, role: heavy.has(id) ? "heavy" : "primary" },
        ]),
      ),
    },
    stored: { approvals: new Map(), received: new Set() },
    accepted,
  });
}

/** Every feed that could be approved, as an instance without settings reads it. */
export const reviewables = (
  catalog: Catalog,
  instanceId: string,
  env: NodeJS.ProcessEnv = {},
): Map<string, ReviewableFeed> =>
  reviewableFeeds(catalog, { instanceId, env, configuration: { feeds: new Map() } });
