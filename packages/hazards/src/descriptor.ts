import { type DomainDescriptor, defineDomain } from "@openconditions/ingest-framework/importer";
import {
  isReviewedIndex,
  SMN_ACQUISITION,
  SMN_MESSAGES,
  SMN_OPERATIONS,
} from "./cap/smn-operations.js";
import { hazardsFeedShape } from "./feed-schema.js";
import { GEONET_ACQUISITION, GEONET_OPERATIONS } from "./geonet/operations.js";
import { JMA_ACQUISITION, JMA_OPERATIONS, JMA_STATE_BYTES } from "./jma/operations.js";

// What the service holds a decode's state and coverage against.
export { GEONET_COVERAGE_MS, GEONET_EVENT, GEONET_ROOM } from "./geonet/operations.js";
export { JMA_CHANNELS, JMA_GAP_MS, JMA_QUAKE_HORIZON_MS } from "./jma/operations.js";
export { situationId } from "./records.js";

/**
 * What a hazards feed publishes: authorities' warnings, wildfires, smoke,
 * earthquakes, and other natural events.
 */
export const HAZARDS_PRODUCTS = ["alerts", "fires", "smoke", "quakes", "events"] as const;

/**
 * The hazards domain: warnings authorities issue as CAP alerts, and hazard
 * events from authorities and satellites. The records are the hazards
 * model's kinds; the domain is where their feeds and formats live.
 */
export const hazardsDomain: DomainDescriptor = defineDomain({
  id: "hazards",
  products: HAZARDS_PRODUCTS,
  feedShape: hazardsFeedShape,
  slots: [
    {
      id: "jma-xml",
      family: "jma",
      kind: "situations",
      products: ["quakes", "alerts"],
      modes: ["full"],
      roles: { index: { required: true } },
      operations: JMA_OPERATIONS,
      acquisition: JMA_ACQUISITION,
      // Each report only means something against the ones before it.
      state: {
        version: 1,
        reads: [1],
        checked: true,
        maxBytes: JMA_STATE_BYTES,
        documents: "nativeXml",
      },
      limits: {
        inputBytes: 48_000_000,
        decodedBytes: 48_000_000,
        // Weighed as the contract does, which is about three times the text of what is in force.
        outputBytes: 150_000_000,
        artifactBytes: 48_000_000,
      },
      // Every decode restates all that is in force from its state, never from an index.
      completeness: { absence: "ends" },
      // Whose rights the reports embed is not cleared.
      retention: { raw: "never" },
    },
    {
      id: "geonet",
      family: "geonet",
      kind: "situations",
      products: ["quakes"],
      modes: ["full"],
      roles: {
        recent: { required: true },
        detail: { required: true },
        history: { required: true },
        solutions: { required: true },
      },
      facts: { retained: "required" },
      operations: GEONET_OPERATIONS,
      acquisition: GEONET_ACQUISITION,
      state: { version: 1, reads: [1], checked: true, maxBytes: 16_000_000 },
      completeness: { absence: "kept" },
    },
    {
      id: "nsw-rfs",
      family: "nsw-rfs",
      kind: "situations",
      products: ["alerts"],
      modes: ["full"],
      roles: { alerts: { required: true } },
      reparseUnchanged: true,
      completeness: { absence: "kept" },
      ordersReports: true,
    },
    {
      id: "cap",
      family: "cap",
      kind: "situations",
      products: ["alerts"],
      modes: ["full"],
      // The CAP messages, the directory listing a walk over them reads, and
      // shapes for the areas they name only by warn cell.
      roles: {
        alerts: { required: true },
        index: { required: false },
        areas: { required: false, beside: true },
      },
      // Only of Argentina's rolling RSS indexes, whose messages outlive their listing.
      operations: SMN_OPERATIONS,
      acquisition: SMN_ACQUISITION,
      messageWindow: SMN_MESSAGES,
      // An update of a warning is a warning with an id of its own.
      completeness: { ids: "renewed" },
    },
    {
      id: "nws",
      family: "cap",
      kind: "situations",
      products: ["alerts"],
      modes: ["full"],
      // The active alerts, and the shapes of the zones the zone-only ones name.
      roles: { alerts: { required: true }, zones: { required: false, beside: true } },
      // An update of a warning is a warning with an id of its own.
      completeness: { ids: "renewed" },
    },
    {
      id: "meteoalarm",
      family: "cap",
      // One hub relays the warnings of every national service.
      credits: "issuer",
      kind: "situations",
      products: ["alerts"],
      modes: ["full"],
      // The countries' warnings, and MeteoAlarm's shapes for the regions they
      // name by EMMA id (other codes reach them through the vendored aliases).
      roles: { alerts: { required: true }, geocodes: { required: false, beside: true } },
      // An update of a warning is a warning with an id of its own.
      completeness: { ids: "renewed" },
    },
    {
      id: "firms",
      family: "fires",
      kind: "measurements",
      // A row of about 80 bytes becomes a reading of more than a kilobyte, and the
      // world has up to 200,000 a day: far more heap than the size of the file says.
      lane: "large",
      completeness: { end: "unmarked" },
      products: ["fires"],
      modes: ["full"],
      roles: { main: { required: true } },
    },
    {
      id: "slstr-frp",
      family: "fires",
      kind: "measurements",
      completeness: { end: "unmarked" },
      products: ["fires"],
      modes: ["full"],
      // The listing of the granules with a fire, and each granule's fire list.
      roles: { granules: { required: true }, fires: { required: true } },
    },
    {
      id: "wfigs",
      family: "fires",
      kind: "situations",
      products: ["fires"],
      modes: ["full"],
      // The mapped perimeters, and every reported incident with its point.
      roles: { perimeters: { required: false }, incidents: { required: true } },
    },
    {
      id: "effis",
      family: "fires",
      kind: "situations",
      products: ["fires"],
      modes: ["full"],
      roles: { main: { required: true } },
    },
    {
      id: "hms",
      family: "fires",
      kind: "situations",
      products: ["smoke"],
      modes: ["full"],
      roles: { main: { required: true } },
      // Every analysis of the day numbers its plumes anew.
      completeness: { ids: "renewed" },
    },
    {
      id: "usgs",
      family: "events",
      kind: "situations",
      products: ["quakes"],
      modes: ["full"],
      // The last day, which is fresh, and the last month, which catches revisions and deletions.
      roles: { recent: { required: true }, window: { required: true } },
    },
    {
      id: "eonet",
      family: "events",
      kind: "situations",
      products: ["events"],
      modes: ["full"],
      // The open events, and the ones closed lately, which carry the closing date.
      roles: { open: { required: true }, closed: { required: false } },
    },
    {
      id: "gdacs",
      family: "events",
      kind: "situations",
      products: ["events"],
      modes: ["full"],
      // The event list, and the CAP areas of the current episodes.
      roles: { events: { required: true }, areas: { required: false, beside: true } },
    },
  ],
  lintFeed: (feed) => {
    const plan = feed.endpoints["alerts"]?.plan;
    if (plan === "acp" && !feed.disabled)
      return ["SMN ACP messages have to state their clocks correctly before activation"];
    if (plan && (feed.format !== "cap" || feed.snapshot))
      return ["SMN RSS requires rolling CAP acquisition without complete-snapshot authority"];
    return [];
  },
  refuseFeed: ({ endpoints }) => {
    const { alerts } = endpoints;
    return alerts?.plan === undefined || isReviewedIndex(alerts)
      ? undefined
      : "SMN: a plan reads the official index it was reviewed for alone";
  },
});
