import { createHash } from "node:crypto";
import { type CatalogFeed, requestDefinition } from "@openconditions/ingest-framework";
import { jcs } from "@openconditions/model";
import { slotOf } from "../domains.js";
import { requestsOf } from "./requests.js";

/** The version of how this service reads a feed: raising it retires work admitted before. */
const EXECUTION_VERSION = "x1";

/** Set on a feed by the release it is read under, and kept by a copy of the feed. */
const IMPORTER: unique symbol = Symbol.for("openconditions.feed-importer");

/** A feed with what identifies the importer of its family in the release it belongs to. */
export const readBy = (feed: CatalogFeed, importer: string): CatalogFeed =>
  Object.assign({ ...feed }, { [IMPORTER]: importer });

const importerOf = (feed: CatalogFeed) =>
  (feed as CatalogFeed & { readonly [IMPORTER]?: string })[IMPORTER];

/** Set on a feed read by another account than the first one entered for it, and kept by a copy. */
const ACCOUNTS: unique symbol = Symbol.for("openconditions.feed-accounts");

/** How often each provider account of a feed was exchanged for another; only those that were. */
export type AccountChanges = Readonly<Record<string, number>>;

/**
 * A feed with whose accounts it is read by: what one account was sent says
 * nothing of what another is, so neither its validators nor its work carry over.
 */
export const readAs = (feed: CatalogFeed, changes: AccountChanges): CatalogFeed =>
  Object.keys(changes).length === 0 ? feed : Object.assign({ ...feed }, { [ACCOUNTS]: changes });

const accountsOf = (feed: CatalogFeed) =>
  (feed as CatalogFeed & { readonly [ACCOUNTS]?: AccountChanges })[ACCOUNTS];

/** The timing one poll is admitted with and keeps, whatever the catalogue says by its end. */
export interface FeedSchedule {
  /** The shortest interval of the feed's data endpoints. */
  cadenceSec: number;
  /** The longest one: how rarely its base data comes. */
  slowestCadenceSec: number;
  freshnessWindowSec: number;
}

const dataCadences = (feed: CatalogFeed) =>
  Object.entries(feed.endpoints)
    .filter(([, endpoint]) => endpoint.decoder === undefined)
    .map(([role, { cadenceSec }]) => [role, cadenceSec] as const);

export function scheduleOf(feed: CatalogFeed): FeedSchedule {
  return {
    cadenceSec: feed.cadenceSec,
    slowestCadenceSec: Math.max(feed.cadenceSec, ...dataCadences(feed).map(([, sec]) => sec)),
    freshnessWindowSec: feed.freshnessWindowSec,
  };
}

/** A feed's timing as one comparable text: `main=300,status=60;fresh=900`. */
export function scheduleKey(feed: CatalogFeed): string {
  const cadences = Object.entries(feed.endpoints)
    .map(([role, { cadenceSec }]) => `${role}=${cadenceSec}`)
    .sort();
  return `${cadences.join(",")};fresh=${feed.freshnessWindowSec}`;
}

const sha256 = (value: unknown) =>
  createHash("sha256")
    .update(jcs(JSON.parse(JSON.stringify(value))))
    .digest("hex")
    .slice(0, 32);

const digests = new WeakMap<CatalogFeed, { requests: string; execution: string }>();

/**
 * What identifies how a feed is read: everything its definition says and its
 * format adds to its requests ({@link requestsOf}), but where
 * the file lies, who looks after it and its timing, which is bound apart
 * ({@link scheduleKey}): a poll under way finishes under the interval it began
 * with, and nothing it stores depends on the next one. What is derived from the
 * licence and terms is left out: the source's policy decides that. With the
 * definition goes the importer that decodes it, what is kept of its answers,
 * and for a format whose reader is told the interval, the interval as well.
 */
function digestsOf(feed: CatalogFeed): { requests: string; execution: string } {
  const known = digests.get(feed);
  if (known !== undefined) return known;
  const accounts = accountsOf(feed);
  const { plan, beside, manner } = requestsOf(feed);
  const definition = {
    ...requestDefinition(feed),
    requests: { plan, beside, manner },
    ...(accounts ? { accounts } : {}),
  };
  const told = slotOf(feed).facts?.cadenceSec === undefined ? undefined : scheduleKey(feed);
  const digest = {
    requests: sha256(definition),
    execution: `${EXECUTION_VERSION}.${sha256({ ...definition, importer: importerOf(feed), told, outputs: feed.outputs, keepsRawFiles: feed.keepsRawFiles })}`,
  };
  digests.set(feed, digest);
  return digest;
}

export const executionDigest = (feed: CatalogFeed): string => digestsOf(feed).execution;

/**
 * What of it says which requests are made, as whom and for what, whoever reads
 * the answers: where it is unchanged, what was fetched before still stands.
 */
export const requestDigest = (feed: CatalogFeed): string => digestsOf(feed).requests;

/**
 * Who makes what of a feed's answers: the artifact that decodes them for the
 * feed as it is read now. An answer is unchanged only for the reader that
 * accepted it. Another account, selection or artifact makes another one.
 */
export const readerOf = (feed: CatalogFeed, artifact: string): string =>
  `${executionDigest(feed)}/${artifact}`;
