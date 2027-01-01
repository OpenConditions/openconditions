import { createHash } from "node:crypto";
import { slotAgreement } from "@openconditions/importer-contract";
import {
  type CatalogFeed,
  feedAccounts,
  requestDefinition,
} from "@openconditions/ingest-framework";
import { jcs } from "@openconditions/model";
import { slotOf } from "../domains.js";
import { ordinary } from "../importers/ordinary.js";
import { HOST_PAIR } from "../releases/host.js";
import { requestsOf } from "./requests.js";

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

interface Digests {
  requests: string;
  execution: string;
  reading: string;
  answers: Readonly<Record<string, string>>;
  polls: Readonly<Record<string, string>>;
}

const digests = new WeakMap<CatalogFeed, Digests>();

/**
 * What identifies how a feed is read: everything its definition says and its
 * format adds to its requests ({@link requestsOf}), but where
 * the file lies, who looks after it and its timing, which is bound apart
 * ({@link scheduleKey}): a poll under way finishes under the interval it began
 * with, and nothing it stores depends on the next one. What is derived from the
 * licence and terms is left out: the source's policy decides that. With the
 * definition goes the importer that decodes it with the host profile it was
 * built against, what is kept of its answers, and for a format whose reader is
 * told the interval, the interval as well.
 */
function digestsOf(feed: CatalogFeed): Digests {
  const known = digests.get(feed);
  if (known !== undefined) return known;
  const accounts = accountsOf(feed);
  const { endpoints, plan, beside, manner } = requestsOf(feed);
  const { endpoints: answers, ...common } = requestDefinition(feed);
  const definition = {
    ...common,
    requests: { plan, beside, manner },
    ...(accounts ? { accounts } : {}),
  };
  const requests = sha256({ ...definition, endpoints: answers });
  const slot = slotOf(feed);
  const told = slot.facts?.cadenceSec === undefined ? undefined : scheduleKey(feed);
  // A format delivered on its own chooses between host profiles. Bind the same
  // choice on a host that also ships the format itself.
  const profile = slot.id === slot.family && ordinary(slot) ? slotAgreement(slot) : undefined;
  const reading = `${HOST_PAIR.execution}.${sha256({
    requests,
    profile,
    importer: importerOf(feed),
    told,
    outputs: feed.outputs,
    keepsRawFiles: feed.keepsRawFiles,
  })}`;
  // An old job may not keep sending at the former rate. This changes its
  // authority, but neither the representation nor how the reader decodes it.
  const perMinute = feed.requestLimits?.perMinute;
  const roles = Object.keys(feed.endpoints);
  const scope = {
    source: feed.id,
    parent: feed.parentSourceId,
    catalog: feed.catalog,
    auth: feed.auth,
    accounts: feedAccounts(feed),
    changes: accounts,
    settings: feed.resolvedSettings,
  };
  const commonAnswer = sha256(definition);
  const keys = (key: (role: string) => string) =>
    Object.fromEntries(roles.map((role) => [role, key(role)]));
  const digest = {
    requests,
    reading,
    execution:
      perMinute === undefined
        ? reading
        : `${HOST_PAIR.execution}.${sha256({ reading, perMinute })}`,
    // A held answer also depends on the listing or snapshot it builds on.
    answers: keys((role) => {
      const base = feed.endpoints[role]?.each?.role ?? slot.roles[role]?.accumulatesSince;
      return sha256({ commonAnswer, role, endpoint: answers[role], base: base && answers[base] });
    }),
    // Count starts by the reviewed resource, independent of how any other
    // endpoint is read. A plan may also declare its own destination.
    polls: keys((role) => {
      const operations = Object.entries(plan?.operations ?? {}).filter(
        ([, op]) => op.role === undefined || op.role === role,
      );
      const listing = feed.endpoints[role]?.each?.role;
      return sha256({
        ...scope,
        role,
        endpoint: endpoints[role],
        listing: listing && endpoints[listing],
        operations: Object.fromEntries(operations),
      });
    }),
  };
  digests.set(feed, digest);
  return digest;
}

export const executionDigest = (feed: CatalogFeed): string => digestsOf(feed).execution;

/** A new dispatch rate fences earlier work without changing the reader or its inputs and outputs. */
export function changedOnlyPacing(before: CatalogFeed, after: CatalogFeed): boolean {
  const was = digestsOf(before);
  const next = digestsOf(after);
  return was.execution !== next.execution && was.reading === next.reading;
}

/**
 * What of it says which requests are made, as whom and for what, whoever reads
 * the answers: where it is unchanged, what was fetched before still stands.
 */
export const requestDigest = (feed: CatalogFeed): string => digestsOf(feed).requests;

/** Reusable payloads and validators by role, including the account they came to. */
export const answerKeys = (feed: CatalogFeed) => digestsOf(feed).answers;

/** The durable publisher interval for one role. */
export const pollKey = (feed: CatalogFeed, role: string) =>
  `poll ${digestsOf(feed).polls[role]} ${role}`;

/**
 * Who makes what of a feed's answers: the artifact that decodes them for the
 * feed as it is read now. An answer is unchanged only for the reader that
 * accepted it. Another account, selection or artifact makes another one.
 */
export const readerOf = (feed: CatalogFeed, artifact: string): string =>
  `${digestsOf(feed).reading}/${artifact}`;
