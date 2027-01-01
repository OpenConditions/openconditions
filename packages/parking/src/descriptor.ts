import {
  type DomainDescriptor,
  defineDomain,
  type FeedDefinition,
  OSM_SITE_REACH_KM,
  type SlotDescriptor,
} from "@openconditions/ingest-framework/importer";
import {
  PARKING_LAYOUT_FORMATS,
  type ParkingCatalogFeed,
  type ParkingFeedExtension,
  parkingFeedShape,
} from "./feed-schema.js";
import { parkregRefusal } from "./parkreg-acquisition.js";

/** What a parking feed publishes: parking sites, their occupancy and their rates. */
export const PARKING_PRODUCTS = ["parking"] as const;

const MAIN: SlotDescriptor["roles"] = { main: { required: true } };

/** A format of parking sites, read from one `main` payload unless it names its roles. */
function sites(
  id: string,
  family: string,
  roles: SlotDescriptor["roles"] = MAIN,
  over: Partial<SlotDescriptor> = {},
): SlotDescriptor {
  return {
    id,
    family,
    kind: "features",
    products: PARKING_PRODUCTS,
    // On-demand routing reads what a format emits.
    produces: {
      kinds: ["parking_site", "parking_rate"],
      properties: [
        "parking.available",
        "parking.occupied",
        "parking.occupancy_pct",
        "parking.status",
        "parking.trend",
      ],
    },
    modes: ["full"],
    roles,
    // A reading stays valid for two polls where the source does not say.
    facts: { cadenceSec: "required" },
    ...over,
  };
}

/** A site table and the live state of its sites, polled at their own cadences. */
const LIVE_SITES: SlotDescriptor["roles"] = {
  sites: { required: true },
  status: { required: true },
};

const SLOTS: SlotDescriptor[] = [
  ...PARKING_LAYOUT_FORMATS.map((id) =>
    // A table cut at the end of a row reads as a shorter one.
    sites(id, "layouts", MAIN, id === "csv" ? { completeness: { end: "unmarked" } } : undefined),
  ),
  // The site list, the upstream sources that type and credit its sites, and the single bays.
  sites("parkapi-v3", "operators", {
    main: { required: true },
    sources: { required: true },
    spots: { required: false, live: true },
  }),
  sites("datex2", "datex2", LIVE_SITES),
  sites("datex2-light", "datex2"),
  sites("overpass", "cells", MAIN, { modes: ["cell"], cellReach: OSM_SITE_REACH_KM }),
  sites("db-bahnpark", "operators"),
  // The specifications, joined to the garage, P+R and carpool area datasets.
  sites("rdw", "operators", { specs: { required: true }, areas: { required: true } }),
  sites("sbb", "operators"),
  sites("opendatahub", "operators", LIVE_SITES),
  sites("taipei", "operators", LIVE_SITES, { sourceClock: true }),
  sites("hdb", "operators", LIVE_SITES),
  sites("utmc", "operators", LIVE_SITES),
  sites("tfnsw", "operators"),
  sites("vegvesen-parkreg", "parkreg", {
    main: { required: true },
    inventory: { required: true },
  }),
];

const LAYOUTS: ReadonlySet<string> = new Set(PARKING_LAYOUT_FORMATS);

/**
 * A feed in a generic layout is read only through its `layout` block and its
 * `parking` mapping, so both must be written; the feed shape cannot require
 * a field for some formats only.
 */
function lintFeed(feed: FeedDefinition): string[] {
  if (!LAYOUTS.has(feed.format)) return [];
  const own = feed as FeedDefinition & ParkingFeedExtension;
  return [
    ...(own.layout === undefined ? [`format ${feed.format} needs a layout block`] : []),
    ...(own.parking === undefined ? [`format ${feed.format} needs a parking mapping`] : []),
  ];
}

/**
 * The parking domain: car parks, garages and lorry parks, with their live
 * occupancy and their rates.
 */
export const parkingDomain: DomainDescriptor = defineDomain({
  id: "parking",
  products: PARKING_PRODUCTS,
  feedShape: parkingFeedShape,
  slots: SLOTS,
  lintFeed,
  refuseFeed: (feed) =>
    feed.format === "vegvesen-parkreg" ? parkregRefusal(feed as ParkingCatalogFeed) : undefined,
});
