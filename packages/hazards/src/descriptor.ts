import { type DomainDescriptor, defineDomain } from "@openconditions/ingest-framework/importer";
import { hazardsFeedShape } from "./feed-schema.js";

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
      // Its reports only mean something against the state of the ones before
      // them, which the worker holds: no single answer can be decoded.
      modes: [],
      delivery: "session",
      retention: { raw: "never" },
      roles: { index: { required: true } },
    },
    {
      id: "geonet",
      family: "geonet",
      kind: "situations",
      products: ["quakes"],
      modes: ["full"],
      delivery: "session",
      roles: {
        recent: { required: true },
        detail: { required: true },
        history: { required: true },
        solutions: { required: true },
      },
    },
    {
      id: "nsw-rfs",
      family: "nsw-rfs",
      kind: "situations",
      products: ["alerts"],
      modes: ["full"],
      roles: { alerts: { required: true } },
      reparseUnchanged: true,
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
        areas: { required: false },
      },
    },
    {
      id: "nws",
      family: "cap",
      kind: "situations",
      products: ["alerts"],
      modes: ["full"],
      // The active alerts, and the shapes of the zones the zone-only ones name.
      roles: { alerts: { required: true }, zones: { required: false } },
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
      roles: { alerts: { required: true }, geocodes: { required: false } },
    },
    {
      id: "firms",
      family: "fires",
      kind: "measurements",
      products: ["fires"],
      modes: ["full"],
      roles: { main: { required: true } },
    },
    {
      id: "slstr-frp",
      family: "fires",
      kind: "measurements",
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
      roles: { events: { required: true }, areas: { required: false } },
    },
  ],
  lintFeed: (feed) => {
    const mode = feed.endpoints["alerts"]?.smnRss;
    if (mode === "acp" && !feed.disabled)
      return ["SMN ACP requires a real active CAP capture before activation"];
    if (mode && (feed.format !== "cap" || feed.snapshot))
      return ["SMN RSS requires rolling CAP acquisition without complete-snapshot authority"];
    return [];
  },
});
