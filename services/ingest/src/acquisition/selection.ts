import type { IngestRole } from "@openconditions/core/server";
import {
  type Catalog,
  type CatalogFeed,
  type Env,
  resolveSettingValue,
} from "@openconditions/ingest-framework";
import { ingestRoleFromEnv } from "../ingest-role.js";
import { FEEDS, WORKER_FEEDS } from "./names.js";
import {
  descriptionDigest,
  fingerprintOf,
  type ReviewDescription,
  reviewDescription,
  reviewedFingerprint,
} from "./review.js";

const FEED_ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const REVIEW = /^r\d+\.\d+\.[0-9a-f]+$/;
/** Ends the review of a held feed: its evidence covers the material already retained. */
export const RETAINED = "+retained";

/** One entry of the instance's selection: a feed, and the review the operator accepted for it. */
export interface RequestedFeed {
  id: string;
  /** Absent for a bare id, which only asks for a review. */
  review?: string;
  /**
   * The operator attests that the reviewed evidence covers retained material
   * ({@link RETAINED}). It only counts while a use of the feed is held, and
   * then only with the review the hold asks for.
   */
  retained?: true;
}

function entriesOf(env: NodeJS.ProcessEnv, key: string): string[] {
  return (env[key] ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry !== "");
}

function checkId(key: string, id: string): string {
  if (FEED_ID.test(id)) return id;
  const hint = id.includes("*")
    ? "patterns only work in feed-review, which lists the feeds one stands for"
    : 'lower-case letters, digits and "-"';
  throw new Error(`${key}: "${id}" is not a feed id (${hint})`);
}

function checkUnique(key: string, ids: readonly string[]): void {
  const twice = ids.find((id, i) => ids.indexOf(id) !== i);
  if (twice !== undefined) throw new Error(`${key} names ${twice} twice`);
}

/**
 * The instance's selection from `OPENCONDITIONS_INGEST_FEEDS`: comma-separated
 * `feed-id@review` entries, a review ending in `+retained` where it restores a
 * held use. Unset, empty or blank selects nothing. Throws on
 * what cannot be an entry, a pattern included.
 */
export function requestedFeedsFromEnv(env: NodeJS.ProcessEnv = process.env): RequestedFeed[] {
  const requested = entriesOf(env, FEEDS).map((entry): RequestedFeed => {
    const at = entry.indexOf("@");
    const id = checkId(FEEDS, at < 0 ? entry : entry.slice(0, at));
    if (at < 0) return { id };
    const written = entry.slice(at + 1);
    const retained = written.endsWith(RETAINED);
    const review = retained ? written.slice(0, -RETAINED.length) : written;
    if (!REVIEW.test(review)) {
      throw new Error(`${FEEDS}: "${written}" is not a review of ${id}; copy it from feed-review`);
    }
    return { id, review, ...(retained ? { retained } : {}) };
  });
  checkUnique(
    FEEDS,
    requested.map((r) => r.id),
  );
  return requested;
}

/** The feeds another ingest process polls, from `OPENCONDITIONS_INGEST_WORKER_FEEDS`: exact ids. */
export function workerFeedsFromEnv(env: NodeJS.ProcessEnv = process.env): string[] {
  const ids = entriesOf(env, WORKER_FEEDS).map((id) => checkId(WORKER_FEEDS, id));
  checkUnique(WORKER_FEEDS, ids);
  return ids;
}

/** A catalogue feed that could be approved, with what an approval binds to. */
export interface ReviewableFeed {
  feed: CatalogFeed;
  description: ReviewDescription;
  fingerprint: string;
}

/** Every feed of the catalogue the service could contact, by id. */
export function reviewableFeeds(
  catalog: Pick<Catalog, "feeds" | "sources">,
  instanceId: string,
  env: Env = {},
): Map<string, ReviewableFeed> {
  return new Map(
    catalog.feeds.map((source) => {
      // Only address settings are fixed. Account credentials can rotate
      // independently and their values never enter a review.
      const feed = source.settingRefs
        ? {
            ...source,
            resolvedSettings: Object.fromEntries(
              source.settingRefs.map((ref) => [
                ref,
                resolveSettingValue(ref, env, source.sharedFields?.[ref]?.default) ?? "",
              ]),
            ),
          }
        : source;
      const description = reviewDescription(feed, catalog);
      const fingerprint = fingerprintOf(instanceId, feed.id, descriptionDigest(description));
      return [feed.id, { feed, description, fingerprint }];
    }),
  );
}

/** What one process was configured to do, before the database says what is approved. */
export interface Selection {
  role: IngestRole;
  catalog: Catalog;
  requested: ReadonlyMap<string, RequestedFeed>;
  workerFeeds: ReadonlySet<string>;
  reviewable: ReadonlyMap<string, ReviewableFeed>;
  /** The optional network jobs and what they were given: part of a rolling replacement's authority. */
  networkJobs: { osmMaxspeed: boolean; segmentRegions: string; segmentRebuild: string };
}

/** Whether the operator turned on the nightly Overpass lookup of speed limits: only by `true`. */
export function osmMaxspeedEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env["OPENCONDITIONS_OSM_MAXSPEED_FALLBACK"]?.trim().toLowerCase() === "true";
}

/**
 * Reads and checks one process's configuration against the catalogue, without
 * a database. Both processes of a deployment are given the same selection and
 * the same worker list; the role says which side of the list this one takes.
 * Throws where the two contradict each other or a worker has no list. A name
 * the catalogue does not hold is no error: a release may have dropped the
 * feed, and the rest goes on.
 */
export function readSelection(
  catalog: Catalog,
  instanceId: string,
  env: NodeJS.ProcessEnv = process.env,
): Selection {
  const role = ingestRoleFromEnv(env);
  const requested = new Map(requestedFeedsFromEnv(env).map((r) => [r.id, r]));
  const workerFeeds = new Set(workerFeedsFromEnv(env));
  if (role === "heavy" && workerFeeds.size === 0) {
    throw new Error(
      `OPENCONDITIONS_INGEST_ROLE=heavy polls the feeds ${WORKER_FEEDS} names; set it`,
    );
  }
  const reviewable = reviewableFeeds(catalog, instanceId, env);
  for (const id of workerFeeds) {
    if (!requested.has(id)) {
      throw new Error(
        `${WORKER_FEEDS} names ${id}, which ${FEEDS} does not select; both processes need the same two lists`,
      );
    }
    if (reviewable.get(id)?.feed.accessMode === "on_demand") {
      throw new Error(
        `${WORKER_FEEDS} names ${id}, an on-demand feed; only the primary answers reads`,
      );
    }
  }
  return {
    role,
    catalog,
    requested,
    workerFeeds,
    reviewable,
    networkJobs: {
      osmMaxspeed: osmMaxspeedEnabled(env),
      segmentRegions: env["SEGMENT_REGIONS"]?.trim() ?? "",
      segmentRebuild: env["SEGMENT_REBUILD_CRON"]?.trim() ?? "",
    },
  };
}

/**
 * The bulk feeds this process claims before it may read the approvals: its
 * side of the assignment, where the configured review names what the
 * catalogue holds now. The approval epoch can still refuse one, which is then
 * claimed and not polled.
 */
export function claimableFeeds(selection: Selection): CatalogFeed[] {
  return [...selection.requested.values()].flatMap(({ id, review }) => {
    const candidate = selection.reviewable.get(id);
    if (!candidate || candidate.feed.accessMode === "on_demand" || review === undefined) return [];
    if (selection.workerFeeds.has(id) !== (selection.role === "heavy")) return [];
    return reviewedFingerprint(review) === candidate.fingerprint ? [candidate.feed] : [];
  });
}
