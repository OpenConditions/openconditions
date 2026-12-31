import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  type FeedDefinition,
  type ParseContext,
  readCatalogDir,
  regionFileSchema,
  toCatalogFeed,
} from "@openconditions/ingest-framework";
import { chargingDomain } from "../../descriptor.js";
import { type ChargingCatalogFeed, chargingFeedShape } from "../../feed-schema.js";

const FEEDS_DIR = join(import.meta.dirname, "..", "..", "..", "..", "..", "feeds");

let catalogue: Map<string, ChargingCatalogFeed> | undefined;

/**
 * Every feed of `feeds/charging/`, disabled ones included, derived as the
 * loader derives it. The parser tests read their feeds from here, so a
 * mapping the tests pass is the mapping the catalogue ships.
 */
export function chargingCatalogue(): ReadonlyMap<string, ChargingCatalogFeed> {
  catalogue ??= new Map(
    readCatalogDir(FEEDS_DIR, [chargingDomain], { otherDomains: "ignore" }).files.flatMap((file) =>
      file.feeds.map((definition) => {
        const feed = toCatalogFeed(definition, {
          domain: file.domain,
          region: file.region,
          file: file.path,
          maintainers: file.maintainers,
        }) as ChargingCatalogFeed;
        return [feed.id, feed] as const;
      }),
    ),
  );
  return catalogue;
}

/** The id of {@link oicpFeed}. */
export const OICP_FEED_ID = "ch-test-charging";

/**
 * An OICP feed, for the tests of a format no feed of the catalogue is
 * written in: the definition of BFE's files, which they emptied in December
 * 2026 and the fixtures are from.
 */
const oicpFeed = (): ChargingCatalogFeed => {
  const definition = {
    operator: "test",
    product: "charging",
    name: "OICP files",
    tier: "authoritative",
    format: "oicp",
    endpoints: {
      main: { url: "https://example.org/data/oicp.json", cadenceSec: 3600 },
      status: { url: "https://example.org/status/oicp.json", cadenceSec: 300 },
    },
    freshnessWindowSec: 3600,
    license: "LicenseRef-opendata-swiss-terms-by-ask",
    licenseUrl: "https://opendata.swiss/en/terms-of-use",
    attribution: "Bundesamt für Energie BFE / ich-tanke-strom.ch",
    privacyUrl: "https://example.org/privacy",
  };
  const file = regionFileSchema(chargingFeedShape).parse({ feeds: [definition] });
  return toCatalogFeed(file.feeds[0] as unknown as FeedDefinition, {
    domain: "charging",
    region: "ch",
    file: "test",
    maintainers: [],
  }) as ChargingCatalogFeed;
};

/** One charging feed as its region file writes it, or the test feed of a format none has. */
export function catalogFeed(id: string): ChargingCatalogFeed {
  if (id === OICP_FEED_ID) return oicpFeed();
  const feed = chargingCatalogue().get(id);
  if (feed === undefined) throw new Error(`no feed ${id} in feeds/charging`);
  return structuredClone(feed);
}

/** Flanders' public charge points, the MOW WFS, one row per charge point. */
export const flandersFeed = () => catalogFeed("be-vlg-mow-charging");
/** Wallonia's charging infrastructure, a Lambert 72 CSV, one row per connector. */
export const walloniaFeed = () => catalogFeed("be-wal-spw-charging");
/** Hong Kong's public chargers, counts by standard per car park. */
export const hongKongFeed = () => catalogFeed("hk-epd-charging");
/** Transport for NSW's charging locations, a CSV of rating groups. */
export const nswFeed = () => catalogFeed("au-nsw-tfnsw-charging");
/** Victoria's government-funded chargers, a WFS with plug lists. */
export const victoriaFeed = () => catalogFeed("au-vic-deeca-charging");

export const fixture = (name: string): Buffer =>
  readFileSync(join(import.meta.dirname, "..", "fixtures", name));

const PACKAGES = join(import.meta.dirname, "..", "..", "..", "..");

/** A capture of the OCPI decoders' fixtures, read where that package keeps it. */
export const ocpiFixture = (name: string): Buffer =>
  readFileSync(join(PACKAGES, "ocpi", "src", "__tests__", "fixtures", name));

/** A capture of the DATEX II decoders' fixtures, read where that package keeps it. */
export const datexFixture = (name: string): Buffer =>
  readFileSync(join(PACKAGES, "datex2", "src", "__tests__", "fixtures", name));

export const parseContext = (fetchedAt: string, cadenceSec = 300): ParseContext => ({
  fetchedAt,
  cadenceSec,
  reference: {},
});
