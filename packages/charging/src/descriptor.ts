import {
  type DomainDescriptor,
  defineDomain,
  type FeedDefinition,
  OSM_SITE_REACH_KM,
  type SlotDescriptor,
} from "@openconditions/ingest-framework/importer";
import { CHARGING_AUXILIARY } from "./auxiliary.js";
import {
  CHARGING_LAYOUT_FORMATS,
  type ChargingFeedExtension,
  chargingFeedShape,
} from "./feed-schema.js";
import { PUN_ACQUISITION, PUN_OPERATIONS } from "./pun-operations.js";

export * from "./auxiliary.js";

/** Where a GeoFA facility names its charge points. */
const GEOFA_EVSE_FIELDS = [
  "internationalt_id",
  ...[1, 2, 3, 4, 5].map((n) => `internationalt_id${n}`),
];

/** What a charging feed publishes: charging sites, their charge points' status and tariffs. */
export const CHARGING_PRODUCTS = ["charging"] as const;

const MAIN: SlotDescriptor["roles"] = { main: { required: true } };

/**
 * A format of charging sites, read from one `main` payload unless it names
 * its roles; one with a live status role reads that role alone too.
 */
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
    products: CHARGING_PRODUCTS,
    // On-demand routing reads what a format emits.
    produces: {
      kinds: ["charging_site", "evse", "connector", "energy_tariff"],
      properties: ["charging.evse_status", "charging.connector_status"],
    },
    modes: Object.values(roles).some((role) => role.status) ? ["full", "status"] : ["full"],
    roles,
    ...over,
  };
}

const optional = { required: false } as const;
/** What the sites, their plugs and prices are named or described by. */
const beside = { ...optional, beside: true } as const;
/** What the offers are read from: without it, the stored ones stand while valid. */
const prices = { required: false, offers: true } as const;
/** The charge points' live states, polled more often than the rest. */
const liveChanges = { required: false, status: true } as const;
/** As {@link liveChanges}, every charge point with a live state in each answer. */
const liveStatus = { ...liveChanges, states: "whole" } as const;

/** The records of a format that states no live value and no price. */
const INVENTORY = { kinds: ["charging_site", "evse", "connector"], properties: [] };

/** A table, which cut at the end of a row reads as a shorter one. */
const TABLE = { completeness: { end: "unmarked" } } as const;

const SLOTS: SlotDescriptor[] = [
  ...CHARGING_LAYOUT_FORMATS.map((id) =>
    sites(id, "layouts", MAIN, id === "csv" ? TABLE : undefined),
  ),
  // The locations, their EVSEs' live states by uid where the locations are
  // polled slower, the states changed since the last answer where the
  // publisher lists those, the tariffs, and OCPDB's tariff associations and
  // sources.
  sites("ocpi", "ocpi", {
    main: { required: true },
    status: liveStatus,
    changes: { ...liveChanges, accumulatesSince: "status" },
    tariffs: prices,
    associations: prices,
    sources: optional,
  }),
  sites("oicp", "live", { main: { required: true }, status: liveStatus }),
  sites("datex2", "datex2", { main: { required: true }, status: liveStatus }),
  sites("digitraffic", "ocpi", { main: { required: true }, status: liveStatus, tariffs: prices }),
  // Every operator's OCPI in one envelope, the statuses in a file of their own.
  sites("tii-dxp", "ocpi", { main: { required: true }, status: liveStatus, tariffs: prices }),
  // Every operator's OCPI in one list per role, each status naming its location.
  sites("ich-tanke-strom", "ocpi", {
    main: { required: true },
    status: liveStatus,
    changes: { ...liveChanges, accumulatesSince: "status" },
    tariffs: prices,
  }),
  // Greece's register: the locations, and a file of every EVSE's state and
  // prices, which also tells the locations left behind from those in use.
  sites("myfah", "ocpi", {
    main: { required: true },
    status: { ...liveStatus, required: true },
  }),
  sites("overpass", "cells", MAIN, { modes: ["cell"], cellReach: OSM_SITE_REACH_KM }),
  sites("bnetza", "registers", MAIN, TABLE),
  sites("geofa", "geofa", MAIN, {
    produces: INVENTORY,
    // A page without a CRS is read by the request that delivered it.
    facts: { payloadEvidence: "required", endpointUrls: "required" },
    completeness: { absence: "qualified" },
    // One charge point stands at one facility, also where the counts of a
    // facility are unresolved and it names no charge point as a component.
    claims: {
      scheme: "emi3",
      extras: GEOFA_EVSE_FIELDS,
    },
  }),
  // The national register and tariffs exceed the large decode threshold even
  // when the publisher compresses them into a small download.
  sites(
    "irve",
    "irve",
    { main: { required: true }, status: liveStatus, tariffs: prices },
    { lane: "large", ...TABLE },
  ),
  // The stations, and the electric networks list that names their networks.
  sites("afdc", "registers", { main: { required: true }, networks: beside }),
  sites("nobil", "registers"),
  // The reader's files: pools are the sites, the other files join to them;
  // `dynamic.json` adds each point's state (and its prices, read in full only).
  sites("eipa", "live", {
    pools: { required: true },
    stations: { required: true },
    points: { required: true },
    operators: beside,
    dictionary: beside,
    status: { ...liveStatus, offers: true },
  }),
  // One row per charge point, prices included and no live state.
  sites("circuit-electrique", "registers", MAIN, TABLE),
  // New Caledonia's register: the stations, and the charge points declared for them.
  sites("dimenc", "registers", { main: { required: true }, points: { required: true } }),
  sites("cynap", "registers"),
  // One KML, sites and every connector's live state together.
  sites("chargy", "registers"),
  sites("evroam", "registers"),
  // The charger information pages, and the chargers whose state just changed:
  // each status answer holds only the last minutes' changes, so every answer
  // since the information was fetched is read.
  sites("keco", "live", {
    main: { required: true },
    // `period=10`, the longest window the API allows.
    status: { ...liveChanges, accumulatesSince: "main", changesWindowSec: 600 },
  }),
  // The batch file the DataMall link names, sites, prices and states together.
  sites("lta", "registers"),
  // Per city: the stations, the rates per connector, the connectors' live
  // states, and where a feed fetches them the connectors' and charging
  // points' own rows, the operators and the service times.
  sites("tdx", "live", {
    sites: { required: true },
    tariffs: prices,
    status: liveStatus,
    connectors: optional,
    points: beside,
    operators: beside,
    servicetimes: beside,
  }),
  // Per grid cell, full objects. The cap its URL asks for says when an answer was cut.
  sites("ocm", "cells", MAIN, {
    modes: ["cell"],
    facts: { endpointUrls: "required" },
    credits: "upstream",
  }),
  sites("pun", "pun", MAIN, {
    produces: INVENTORY,
    delivery: "generation",
    operations: PUN_OPERATIONS,
    acquisition: PUN_ACQUISITION,
  }),
];

const LAYOUTS: ReadonlySet<string> = new Set(CHARGING_LAYOUT_FORMATS);

/**
 * A feed in a generic layout is read only through its `layout` block and its
 * `charging` mapping, so both must be written; the feed shape cannot require
 * a field for some formats only.
 */
function lintFeed(feed: FeedDefinition): string[] {
  if (!LAYOUTS.has(feed.format)) return [];
  const own = feed as FeedDefinition & ChargingFeedExtension;
  return [
    ...(own.layout === undefined ? [`format ${feed.format} needs a layout block`] : []),
    ...(own.charging === undefined ? [`format ${feed.format} needs a charging mapping`] : []),
  ];
}

/**
 * The charging domain: where an electric vehicle can charge, what each
 * charge point is doing and what charging costs.
 */
export const chargingDomain: DomainDescriptor = defineDomain({
  id: "charging",
  products: CHARGING_PRODUCTS,
  feedShape: chargingFeedShape,
  slots: SLOTS,
  auxiliary: CHARGING_AUXILIARY,
  lintFeed,
});
