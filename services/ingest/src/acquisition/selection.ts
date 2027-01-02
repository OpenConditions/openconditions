import { createHash } from "node:crypto";
import type { CredentialEnv, FeedBlock, IngestRole } from "@openconditions/core/server";
import type { ReleaseManifest } from "@openconditions/importer-contract";
import { type Catalog, type CatalogFeed, credentialField } from "@openconditions/ingest-framework";
import { deploymentSetting } from "../credentials/deployment.js";
import { feedAccounts } from "../credentials/requirements.js";
import {
  type CredentialContext,
  type CredentialGap,
  gapOf,
  type HeldCredentials,
} from "../credentials/source.js";
import { slotOf } from "../domains.js";
import {
  atOneInterval,
  type Configuration,
  outputsKept,
  settingIssue,
  withSettings,
} from "../instance/configuration.js";
import { type AccountChanges, readAs, readBy } from "./execution.js";
import {
  descriptionDigest,
  fingerprintOf,
  type ReviewDescription,
  reviewDescription,
  reviewOf,
} from "./review.js";
import type { StoredState } from "./stored.js";

/** What a decision offers for a feed: the review it accepts. */
export interface RequestedFeed {
  id: string;
  /** Absent while nothing stands for the feed: it then waits for a review. */
  review?: string;
  /**
   * The operator attests that the reviewed evidence covers retained material.
   * It only counts while a use of the feed is held, and then only with the
   * review the hold asks for.
   */
  retained?: true;
}

/** A catalogue feed that could be approved, with what an approval binds to. */
export interface ReviewableFeed {
  /** As it is read here: with the operator's settings and the release's importer. */
  feed: CatalogFeed;
  description: ReviewDescription;
  fingerprint: string;
}

/** An address setting is fixed by the deployment; an account's credential never enters a review. */
const withAddresses = (feed: CatalogFeed, env: CredentialEnv): CatalogFeed =>
  feed.settingRefs
    ? {
        ...feed,
        resolvedSettings: Object.fromEntries(
          feed.settingRefs.map((ref) => {
            const { account, field } = credentialField(feed.id, ref);
            const fallback = feed.sharedFields?.[ref]?.default;
            return [ref, deploymentSetting(env, `${account}.${field}`, fallback) ?? ""];
          }),
        ),
      }
    : feed;

/** The accounts of a feed that are not the first one entered here any more, and how often they changed. */
function accountChanges(feed: CatalogFeed, held: HeldCredentials | undefined): AccountChanges {
  return Object.fromEntries(
    feedAccounts(feed).flatMap((account) => {
      const changes = (held?.sets.get(account)?.identity ?? 1) - 1;
      return changes > 0 ? [[account, changes]] : [];
    }),
  );
}

/** The importer of each family as one identity, equal on every platform a release runs on. */
export function familyImporters(
  manifest: Pick<ReleaseManifest, "artifacts">,
): ReadonlyMap<string, string> {
  const digests = new Map<string, string[]>();
  for (const { family, digest } of manifest.artifacts) {
    digests.set(family, [...(digests.get(family) ?? []), digest]);
  }
  return new Map(
    [...digests].map(([family, all]) => [
      family,
      createHash("sha256").update(all.sort().join("\n")).digest("hex"),
    ]),
  );
}

/** What makes the feeds of a catalogue this instance's own. */
export interface FeedContext {
  instanceId: string;
  configuration: Pick<Configuration, "feeds">;
  /** {@link familyImporters} of the release; absent, feeds are bound to no importer. */
  importers?: ReadonlyMap<string, string>;
  env?: CredentialEnv;
  /** What is held for the accounts the feeds are read by; absent, none was ever entered. */
  held?: HeldCredentials;
}

/**
 * Every feed of the catalogue the service could contact, by id. What is
 * reviewed is the catalogue's own definition: settings only lower what it
 * allows, so none of them asks for another review.
 */
export function reviewableFeeds(
  catalog: Pick<Catalog, "feeds" | "sources">,
  { instanceId, configuration, importers, held, env = {} }: FeedContext,
): Map<string, ReviewableFeed> {
  return new Map(
    catalog.feeds.map((source) => {
      const changes = accountChanges(source, held);
      const feed = readAs(withAddresses(source, env), changes);
      const description = reviewDescription(feed, catalog, changes);
      const fingerprint = fingerprintOf(instanceId, feed.id, descriptionDigest(description));
      const settings = configuration.feeds.get(feed.id);
      // Settings a later definition no longer admits are left out, and said to be.
      // What is not selected stays left out even then.
      const outputs = outputsKept(feed, settings?.options.outputs);
      const set =
        settings && settingIssue(feed, settings) === undefined
          ? withSettings(feed, settings)
          : outputs
            ? { ...feed, outputs }
            : feed;
      const importer = importers?.get(`${feed.domain}/${slotOf(feed).family}`);
      const paced = atOneInterval(set);
      const read = importer === undefined ? paced : readBy(paced, importer);
      return [feed.id, { feed: read, description, fingerprint }];
    }),
  );
}

/** What one process works by: the release's catalogue under the instance's configuration. */
export interface Selection {
  role: IngestRole;
  /** The catalogue with every feed as it is read here. */
  catalog: Catalog;
  requested: ReadonlyMap<string, RequestedFeed>;
  /** The selected feeds the heavy process polls. */
  workerFeeds: ReadonlySet<string>;
  /** The selected feeds whose work stands still, and why. */
  blocked: ReadonlyMap<string, FeedBlock>;
  reviewable: ReadonlyMap<string, ReviewableFeed>;
  /** Why feeds of the catalogue, by id, have no credentials to go by in this process. */
  unprovided: ReadonlyMap<string, CredentialGap>;
  /** Whether the deployment turned on the nightly lookup of speed limits. */
  osmMaxspeed: boolean;
}

/** The network jobs the deployment sets, which a rolling replacement has to share. */
interface NetworkJobs {
  osmMaxspeed: boolean;
  segmentRegions: string;
  segmentRebuild: string;
}

/** Whether the operator turned on the nightly Overpass lookup of speed limits: only by `true`. */
export function osmMaxspeedEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env["OPENCONDITIONS_OSM_MAXSPEED_FALLBACK"]?.trim().toLowerCase() === "true";
}

export const networkJobsFromEnv = (env: NodeJS.ProcessEnv = process.env): NetworkJobs => ({
  osmMaxspeed: osmMaxspeedEnabled(env),
  segmentRegions: env["SEGMENT_REGIONS"]?.trim() ?? "",
  segmentRebuild: env["SEGMENT_REBUILD_CRON"]?.trim() ?? "",
});

/** What a selection is made of. */
export interface SelectionSource extends FeedContext {
  role: IngestRole;
  configuration: Configuration;
  catalog: Catalog;
  /** What the database holds: the approvals that stand are offered again. */
  stored: Pick<StoredState, "approvals" | "received">;
  /** The reviews a change accepts now, in place of what stands. */
  accepted?: ReadonlyMap<string, RequestedFeed>;
  /** Whether the publisher took back what a feed is read by. */
  withdrawn?: (feed: CatalogFeed) => boolean;
  /** Whether what is selected of a feed serves nothing it is collected for. */
  unused?: (feed: CatalogFeed) => boolean;
  /** Whether the instance was restored and is held: no feed of it is asked for then. */
  recovering?: boolean;
  env?: NodeJS.ProcessEnv;
  /** What opens the credentials held, to say which feeds have some to go by; absent, none is checked. */
  keeper?: CredentialContext;
}

/**
 * The selection the configuration comes to. A selected feed offers the approval
 * it has, which stands for as long as the catalogue asks for the same; only
 * a change that accepts a review offers another.
 */
export function selectionOf(source: SelectionSource): Selection {
  const {
    role,
    configuration,
    stored,
    accepted,
    withdrawn,
    recovering,
    unused,
    env = process.env,
  } = source;
  const reviewable = reviewableFeeds(source.catalog, { ...source, env });
  const requested = new Map<string, RequestedFeed>();
  const workerFeeds = new Set<string>();
  const blocked = new Map<string, FeedBlock>();
  for (const [id, settings] of configuration.feeds) {
    const prior = stored.approvals.get(id);
    const standing = prior?.review ? reviewOf(prior.epoch, prior.review) : undefined;
    requested.set(id, accepted?.get(id) ?? { id, ...(standing ? { review: standing } : {}) });
    const feed = reviewable.get(id)?.feed;
    if (settings.role === "heavy" && feed?.accessMode !== "on_demand") workerFeeds.add(id);
    const idle = feed !== undefined && unused?.(feed) === true;
    // What a restored feed was unused for is known from its approval alone, so that keeps it.
    if (recovering) blocked.set(id, idle ? "unused" : "recovering");
    else if (feed && withdrawn?.(feed)) blocked.set(id, "withdrawn");
    else if (settings.paused) blocked.set(id, "paused");
    else if (idle) blocked.set(id, "unused");
    // Last, so that what else keeps it still is known when this instance collects it again.
    else if (stored.received.has(id)) blocked.set(id, "received");
  }
  const { catalog, keeper, held } = source;
  const unprovided = new Map(
    (keeper && held ? [...catalog.feeds, ...catalog.disabled] : []).flatMap((feed) => {
      const gap = gapOf(keeper as CredentialContext, feed, held as HeldCredentials);
      return gap === undefined ? [] : [[feed.id, gap] as const];
    }),
  );
  return {
    role,
    catalog: {
      ...catalog,
      feeds: catalog.feeds.map((feed) => reviewable.get(feed.id)?.feed ?? feed),
    },
    requested,
    workerFeeds,
    blocked,
    reviewable,
    unprovided,
    osmMaxspeed: osmMaxspeedEnabled(env),
  };
}
