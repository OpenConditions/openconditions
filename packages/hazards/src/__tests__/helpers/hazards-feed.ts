import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  type FeedDefinition,
  type ParseContext,
  type Region,
  readCatalogDir,
  regionFileSchema,
  toCatalogFeed,
} from "@openconditions/ingest-framework";
import type { CapAlert } from "../../cap/types.js";
import { hazardsDomain } from "../../descriptor.js";
import { type HazardsCatalogFeed, hazardsFeedShape } from "../../feed-schema.js";

const FEEDS_DIR = join(import.meta.dirname, "..", "..", "..", "..", "..", "feeds");

let catalogue: Map<string, HazardsCatalogFeed> | undefined;

/**
 * Every feed of `feeds/hazards/`, disabled ones included, derived as the
 * loader derives it; empty while the catalogue has no hazards feeds.
 */
export function hazardsCatalogue(): ReadonlyMap<string, HazardsCatalogFeed> {
  catalogue ??= new Map(
    readCatalogDir(FEEDS_DIR, [hazardsDomain], { otherDomains: "ignore" }).files.flatMap((file) =>
      file.feeds.map((definition) => {
        const feed = toCatalogFeed(definition, {
          domain: file.domain,
          region: file.region,
          file: file.path,
          maintainers: file.maintainers,
        }) as HazardsCatalogFeed;
        return [feed.id, feed] as const;
      }),
    ),
  );
  return catalogue;
}

/** One hazards feed as its region file writes it. */
export function catalogFeed(id: string): HazardsCatalogFeed {
  const feed = hazardsCatalogue().get(id);
  if (feed === undefined) throw new Error(`no feed ${id} in feeds/hazards`);
  return structuredClone(feed);
}

/**
 * A hazards feed written as a region file would write it, checked against
 * the hazards feed shape and the domain's lint, and derived as the loader
 * derives it: what the parser tests run on before the catalogue carries the
 * feed.
 */
export function hazardFeed(
  region: Region,
  definition: Record<string, unknown>,
): HazardsCatalogFeed {
  const parsed = regionFileSchema(hazardsFeedShape).parse({ feeds: [definition] });
  const def = parsed.feeds[0] as FeedDefinition;
  const issues = hazardsDomain.lintFeed?.(def) ?? [];
  if (issues.length > 0) throw new Error(`feed lint: ${issues.join("; ")}`);
  return toCatalogFeed(def, {
    domain: "hazards",
    region,
    file: `feeds/hazards/${region}.jsonc`,
    maintainers: [],
  }) as HazardsCatalogFeed;
}

export const fixture = (name: string): Buffer =>
  readFileSync(join(import.meta.dirname, "..", "fixtures", name));

/** The Irish capture, a message of awareness level green, as the warning it is at yellow. */
export function yellowIreland() {
  const doc = JSON.parse(fixture("meteoalarm-ireland.json").toString("utf8")) as {
    warnings: { alert: CapAlert }[];
  };
  for (const { alert } of doc.warnings)
    for (const { parameter } of alert.info ?? [])
      for (const p of parameter ?? [])
        if (p.valueName === "awareness_level") p.value = "2; yellow; Moderate";
  return doc;
}

export const dwdFeed = () => catalogFeed("de-dwd-alerts");
export const firmsViirsFeed = () => catalogFeed("nasa-firms-viirs-fires");
export const firmsModisFeed = () => catalogFeed("nasa-firms-modis-fires");
export const usgsFeed = () => catalogFeed("usgs-quakes");
export const eonetFeed = () => catalogFeed("nasa-eonet-events");
export const gdacsFeed = () => catalogFeed("gdacs-events");

/** The stub serves today, returns 404 for yesterday and omits the written homepage. */
export function ecccFeed(): HazardsCatalogFeed {
  const feed = catalogFeed("ca-eccc-alerts");
  feed.endpoints["index"]!.urls = [
    "https://dd.example.org/{utcDate-1}/WXO-DD/alerts/cap/{utcDate-1}/",
    "https://dd.example.org/{utcDate}/WXO-DD/alerts/cap/{utcDate}/",
  ];
  return toCatalogFeed(
    { ...feed, homepage: undefined },
    {
      domain: "hazards",
      region: "ca",
      file: feed.file,
      maintainers: feed.maintainers,
    },
  );
}

export function nwsFeed() {
  const feed = catalogFeed("us-nws-alerts");
  feed.endpoints["zones"]!.cadenceSec = 2592000;
  return feed;
}

/** Ireland returns 404 in the three-country partial fetch. Keep the fixture credit. */
export function meteoalarmFeed() {
  const feed = catalogFeed("eu-meteoalarm-alerts");
  feed.endpoints["alerts"]!.urls = ["austria", "france", "ireland"].map(
    (country) => `https://feeds.meteoalarm.org/api/v1/warnings/feeds-${country}`,
  );
  feed.attribution = "EUMETNET - MeteoAlarm";
  return feed;
}

/** These captures are one response per layer, without paging or field selection. */
function capturedLayer(feed: HazardsCatalogFeed, role: string, order = "") {
  const endpoint = feed.endpoints[role]!;
  const url = new URL(endpoint.url!);
  url.search = `?where=1%3D1&outSR=4326&f=geojson${order}`;
  endpoint.url = url.href;
  delete endpoint.pagination;
}

export function wfigsFeed() {
  const feed = catalogFeed("us-nifc-fires");
  capturedLayer(feed, "perimeters");
  capturedLayer(feed, "incidents");
  feed.attribution =
    "National Interagency Fire Center (NIFC) / WFIGS and contributing agencies, dynamic data, not legal documents.";
  return feed;
}

export function hmsFeed() {
  const feed = catalogFeed("us-noaa-hms-smoke");
  capturedLayer(feed, "main", "&orderByFields=FID");
  return feed;
}

export function effisFeed() {
  const feed = catalogFeed("eu-effis-fires");
  feed.attribution =
    "EFFIS / Copernicus Emergency Management Service, © European Union, modified by OpenConditions.";
  return feed;
}

export const parseContext = (fetchedAt: string, cadenceSec = 300): ParseContext => ({
  fetchedAt,
  cadenceSec,
  reference: {},
});
