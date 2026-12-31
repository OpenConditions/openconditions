import type { DomainDescriptor } from "./catalog/domain.js";
import { feedBaseShape } from "./catalog/schema.js";
import type { CatalogFeed, FeedEndpoint } from "./catalog/types.js";

/**
 * The fields of a feed every reader may see: who publishes it, under which
 * terms, and how its records are to be dated. Requests, credentials, limits
 * and file paths stay with the host.
 */
const READER_FIELDS = [
  "id",
  "domain",
  "format",
  "product",
  "region",
  "country",
  "license",
  "licenseUrl",
  "attribution",
  "accessMode",
  "freshnessWindowSec",
  "snapshot",
  "extrasAllow",
  "onDemand",
] as const satisfies readonly (keyof CatalogFeed)[];

/** What a reader sees of an endpoint: that the feed has the role, and how its answer is arranged. */
export type ReaderEndpoint = Pick<FeedEndpoint, "geofa" | "smnRss">;

/**
 * A feed as its reader sees it: the public fields and, in a domain's own type,
 * the fields that domain adds. A reader typed on it cannot depend on how the
 * feed is fetched.
 */
export type ReaderFeed = Pick<CatalogFeed, (typeof READER_FIELDS)[number]> & {
  endpoints: Readonly<Record<string, ReaderEndpoint>>;
};

/** The public projection of a feed for its domain's readers. */
export function readerFeed(feed: CatalogFeed, domain: DomainDescriptor): ReaderFeed {
  const own = Object.keys(domain.feedShape).filter((field) => !Object.hasOwn(feedBaseShape, field));
  const all = feed as unknown as Record<string, unknown>;
  return {
    ...Object.fromEntries(
      [...READER_FIELDS, ...own].flatMap((field) =>
        all[field] === undefined ? [] : [[field, all[field]]],
      ),
    ),
    endpoints: Object.fromEntries(
      Object.entries(feed.endpoints).map(([role, { geofa, smnRss }]) => [
        role,
        { ...(geofa ? { geofa } : {}), ...(smnRss ? { smnRss } : {}) },
      ]),
    ),
  } as ReaderFeed;
}
