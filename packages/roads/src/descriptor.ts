import {
  type DomainDescriptor,
  defineDomain,
  type FeedDefinition,
  type SlotDescriptor,
} from "@openconditions/ingest-framework/importer";
import { FINTRAFFIC_SENSOR_CONSTANTS_URL, ROADS_AUXILIARY } from "./auxiliary.js";
import { type RoadFeed, roadsFeedShape } from "./feed-schema.js";
import { FLOW_REPORTS } from "./flow-reports.js";

export * from "./auxiliary.js";
export { EFFECT_ONLY_KINDS } from "./situation/natures.js";

/**
 * What a roads feed publishes: situations, conditions, measured traffic flow,
 * journey times along defined routes, or the message signs along the roads and
 * what they show. Journey times are a product of their own because sensor
 * matching and segment speeds read every `flow` feed.
 */
export const ROAD_PRODUCTS = ["events", "conditions", "flow", "traveltimes", "signs"] as const;

/** A situation format, read from one `main` payload. */
function situations(
  id: string,
  family: string,
  over: Partial<SlotDescriptor> = {},
): SlotDescriptor {
  return {
    id,
    family,
    kind: "situations",
    products: ["events", "conditions"],
    modes: ["full"],
    roles: { main: { required: true } },
    ...over,
  };
}

/**
 * What can be selected of a flow format: the speeds with the levels of service
 * that stand for them, which routing reads, the counts, the detail per lane and
 * vehicle class, the congestion drawn from the levels, and the speeds' history.
 */
function flowOutputs(format: string): Pick<SlotDescriptor, "outputs" | "places"> {
  const { properties, channels, places } = FLOW_REPORTS[format] ?? { properties: [] };
  const reported = (...codes: string[]) => codes.filter((code) => properties.includes(code));
  const volumes = reported("traffic.volume", "traffic.occupancy");
  const classes = reported("traffic.vehicle_class_speed");
  return {
    ...(places === undefined ? {} : { places }),
    outputs: {
      speeds: {
        title: "speeds and levels of service of each site",
        properties: ["traffic.speed", "traffic.los"],
      },
      ...(volumes.length > 0
        ? { volumes: { title: "vehicle counts and occupancy", properties: volumes } }
        : {}),
      ...(channels === true || classes.length > 0
        ? {
            channels: {
              title: "readings of each lane and vehicle class",
              ...(classes.length > 0 ? { properties: classes } : {}),
              components: true as const,
              needs: volumes.length > 0 ? ["speeds", "volumes"] : ["speeds"],
            },
          }
        : {}),
      overlays: { title: "congestion shown on the map", situations: true },
      ...(properties.includes("traffic.speed")
        ? { history: { title: "what the speeds were", history: true as const, needs: ["speeds"] } }
        : {}),
    },
  };
}

/**
 * A measurement format. `sites` names the decoders of its site table or
 * station registry, and is required when the parser cannot place a reading
 * without it (the payload names sites by id only); a format whose payload
 * carries its own geometry reads no reference data.
 */
function measurements(
  id: string,
  family: string,
  sites?: { required: boolean; decoders: readonly string[] },
  over: Partial<SlotDescriptor> = {},
): SlotDescriptor {
  return {
    id,
    family,
    kind: "measurements",
    products: ["flow"],
    modes: ["full"],
    roles: { main: { required: true }, ...(sites ? { sites } : {}) },
    // A reading without a time of its own is dated to its poll.
    facts: { cadenceSec: "required" },
    ...flowOutputs(id),
    ...over,
  };
}

/** A format of message signs and what they show. */
function signs(id: string, family: string, over: Partial<SlotDescriptor> = {}): SlotDescriptor {
  return {
    id,
    family,
    kind: "features",
    products: ["signs"],
    produces: { kinds: ["vms", "sign_face"], properties: ["vms.display"] },
    modes: ["full"],
    roles: { main: { required: true } },
    ...over,
  };
}

const SLOTS: SlotDescriptor[] = [
  situations("sevas", "sevas", {
    reparseUnchanged: true,
    transactionalRoles: true,
    atomicCandidate: true,
  }),
  // The response's own age bounds how long its signs may be shown.
  signs("caltrans-cms", "agencies", {
    facts: { publicationExpiresAt: "optional" },
    shownWhile: "http-fresh",
  }),
  situations("caltrans-lcs", "caltrans-lcs", {
    reparseUnchanged: true,
    transactionalRoles: true,
    atomicCandidate: true,
  }),
  situations("datex2", "datex2"),
  situations("open511", "us-511"),
  situations("wzdx", "work-zones"),
  // A record still listed once its planned end is past has not ended by it.
  situations("geojson", "layouts", { reparseUnchanged: true }),
  situations("cars", "us-511"),
  situations("ibi511", "us-511", { reparseUnchanged: true }),
  // The same 511 platform's road conditions, whose records name its format.
  situations("ibi511-conditions", "us-511", { sourceFormats: ["ibi511"] }),
  situations("lta", "agencies"),
  situations("gddkia", "agencies"),
  situations("flatjson", "layouts", { reparseUnchanged: true }),
  situations("trafikverket", "agencies"),
  situations("autobahn", "agencies"),
  situations("digitraffic", "agencies"),
  situations("ohgo-events", "agencies"),
  situations("vic-disruptions", "agencies"),
  situations("wa-webeoc", "agencies"),
  // Partial-snapshot CIFS drafts carry a retrieval TTL (freshness.expiresAt);
  // HTTP 304 must replay the last accepted payload so revalidated records renew
  // expiry, and transactionalRoles prevents a rejected poll from poisoning it.
  situations("cifs", "work-zones", { reparseUnchanged: true, transactionalRoles: true }),
  measurements(
    "datex2-measured",
    "datex2-measured",
    { required: false, decoders: ["datex2-sites", "france-comptage-csv"] },
    { target: "native", modes: ["stream"], lane: "stream" },
  ),
  measurements("datex2-elaborated", "datex2", { required: false, decoders: ["datex2-locations"] }),
  measurements(
    "fintraffic-tms",
    "sensors",
    { required: true, decoders: ["fintraffic-stations"] },
    { alsoRequests: [FINTRAFFIC_SENSOR_CONSTANTS_URL] },
  ),
  measurements("webtris", "sensors", { required: true, decoders: ["webtris-sites"] }),
  measurements("nyc-dot", "agencies"),
  measurements("ohgo", "agencies"),
  measurements("trafikverket-flow", "agencies"),
  measurements("bonn", "sensors"),
  measurements("informo", "sensors"),
  measurements("lta-speedbands", "agencies"),
  measurements("miv", "sensors", { required: true, decoders: ["miv-config"] }),
  measurements("fdt", "sensors"),
  measurements("hk-td", "sensors", { required: true, decoders: ["hk-detector-csv"] }),
  measurements("geojson-flow", "layouts"),
  measurements(
    "bcn-trams",
    "sensors",
    { required: true, decoders: ["bcn-trams-csv"] },
    { completeness: { end: "unmarked" } },
  ),
  measurements("digitraffic-traffic-measurement", "sensors"),
  measurements(
    "datex2-travel-times",
    "datex2-travel-times",
    { required: true, decoders: ["datex2-travel-time-routes"] },
    {
      products: ["traveltimes"],
      produces: { kinds: ["travel_time_route"], properties: ["traffic.travel_time"] },
      modes: ["full", "stream"],
      lane: "stream",
      // Its readings carry their own minute.
      facts: {},
      outputs: {
        traveltimes: {
          title: "journey times along routes",
          properties: ["traffic.travel_time"],
        },
      },
    },
  ),
  signs("cars-signs", "us-511"),
];

/** The formats that read every source time through `sourceTimestamp`/`validityBound`. */
const READ_LOCAL_TIMES_MARKED_UTC = new Set(["geojson", "flatjson", "bonn"]);

/**
 * A road feed's own checks: local times marked UTC are local in its
 * `timezone` (without one they would be read as UTC again, as written), and
 * only a format reading all its times so honours them.
 */
function lintFeed(feed: FeedDefinition): string[] {
  const own = feed as FeedDefinition & Pick<RoadFeed, "timezone" | "localTimesMarkedUtc">;
  if (!own.localTimesMarkedUtc) return [];
  return [
    ...(own.timezone === undefined
      ? ["localTimesMarkedUtc needs the timezone the local times are in"]
      : []),
    ...(READ_LOCAL_TIMES_MARKED_UTC.has(feed.format)
      ? []
      : [`format ${feed.format} does not read localTimesMarkedUtc`]),
  ];
}

/**
 * The roads domain: road situations and conditions (DATEX II, WZDx, Open511
 * and the national formats), measured traffic flow, journey times and signs.
 */
export const roadsDomain: DomainDescriptor = defineDomain({
  id: "roads",
  products: ROAD_PRODUCTS,
  feedShape: roadsFeedShape,
  slots: SLOTS,
  auxiliary: ROADS_AUXILIARY,
  lintFeed,
});
