import { createHash } from "node:crypto";
import type { CatalogFeed } from "@openconditions/ingest-framework";
import { jcs } from "@openconditions/model";

/** The version of how this service reads a feed: raising it retires work admitted before. */
const EXECUTION_VERSION = "x1";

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

const digests = new WeakMap<CatalogFeed, string>();

/**
 * What identifies how a feed is read: everything its definition says but where
 * the file lies, who looks after it and its timing, which is bound apart
 * ({@link scheduleKey}): a poll under way finishes under the interval it began
 * with, and nothing it stores depends on the next one. What is derived from the
 * licence and terms is left out: the source's policy decides that.
 */
export function executionDigest(feed: CatalogFeed): string {
  const known = digests.get(feed);
  if (known !== undefined) return known;
  const {
    file: _file,
    maintainers: _maintainers,
    cadenceSec: _cadence,
    freshnessWindowSec: _window,
    rights: _rights,
    evidence: _evidence,
    permissions: _permissions,
    restricted: _restricted,
    endpoints,
    ...rest
  } = feed;
  const read = Object.fromEntries(
    Object.entries(endpoints).map(([role, { cadenceSec: _sec, ...endpoint }]) => [role, endpoint]),
  );
  const content = jcs(JSON.parse(JSON.stringify({ ...rest, endpoints: read })));
  const hash = createHash("sha256").update(content).digest("hex").slice(0, 32);
  const digest = `${EXECUTION_VERSION}.${hash}`;
  digests.set(feed, digest);
  return digest;
}
