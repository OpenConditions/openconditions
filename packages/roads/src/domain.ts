import type { Readable } from "node:stream";
import {
  defineIngestDomain,
  type EndpointRole,
  emptyParseOutput,
  type FeedDefinition,
  type FeedFormat,
  type IngestDomain,
  maxFeedBytes,
  type ParseContext,
  type ParseOutput,
  type StreamingParse,
} from "@openconditions/ingest-framework";
import { parseCaltransCms } from "./caltrans-cms.js";
import { parseCaltransLcs } from "./caltrans-lcs.js";
import { parseCarsSigns } from "./cars-signs.js";
import { autobahnIndexResolver, wzdxRegistryResolver } from "./catalog/index.js";
import { type RoadFeed, roadsFeedShape } from "./feed-schema.js";
import { feedToSourceDescriptor } from "./feeds.js";
import { FINTRAFFIC_SENSOR_CONSTANTS_URL } from "./fintraffic-constants.js";
import type { FlowContext, FlowOutput, FlowSites } from "./flow-output.js";
import type { FlowFormatCode } from "./flow-parsers.js";
import { measuredDataReader, parseEvents, parseFlows, type SituationFormatCode } from "./parse.js";
import { parseSevasFeed } from "./sevas-feed.js";
import { travelTimeReader } from "./travel-times/output.js";
import type { TravelTimeRoutes } from "./travel-times/routes.js";

/**
 * What a roads feed publishes: situations, conditions, measured traffic flow,
 * journey times along defined routes, or the message signs along the roads and
 * what they show. Journey times are a product of their own because sensor
 * matching and segment speeds read every `flow` feed.
 */
export const ROAD_PRODUCTS = ["events", "conditions", "flow", "traveltimes", "signs"] as const;

/**
 * The decoders of roads reference data: DATEX site tables and predefined
 * locations, and the station registries of the flow feeds keyed by station id.
 */
export const ROAD_REFERENCE_DECODERS = [
  "datex2-sites",
  "datex2-locations",
  "datex2-travel-time-routes",
  "fintraffic-stations",
  "webtris-sites",
  "miv-config",
  "france-comptage-csv",
  "hk-detector-csv",
  "bcn-trams-csv",
] as const;

export type RoadReferenceDecoder = (typeof ROAD_REFERENCE_DECODERS)[number];

const MAIN: EndpointRole = { required: true };

function situations(
  id: SituationFormatCode,
  extra: Partial<Pick<FeedFormat<RoadFeed>, "reparseUnchanged" | "transactionalRoles">> = {},
): FeedFormat<RoadFeed> {
  return {
    id,
    kind: "situations",
    products: ["events", "conditions"],
    endpoints: { main: MAIN },
    ...extra,
    parse: (feed, payloads, ctx) =>
      parseEvents(feed, payloads["main"] ?? [], { fetchedAt: ctx.fetchedAt }),
  };
}

const flowContext = (ctx: ParseContext): FlowContext => ({
  now: ctx.fetchedAt,
  cadenceSec: ctx.cadenceSec,
});

const sitesOf = (ctx: ParseContext) => ctx.reference["sites"] as FlowSites | undefined;

/** A poll's flow drafts as a parse output: flow carries no offers. */
function flowParseOutput(flow: FlowOutput): ParseOutput {
  return { ...emptyParseOutput(), ...flow };
}

/**
 * A measurement format. `sites` names the decoders of its site table or
 * station registry, and is required when the parser cannot place a reading
 * without it (the payload names sites by id only); a format whose payload
 * carries its own geometry reads no reference data.
 */
function measurements(
  id: FlowFormatCode,
  sites?: { required: boolean; decoders: readonly RoadReferenceDecoder[] },
  stream?: StreamingParse<RoadFeed>,
): FeedFormat<RoadFeed> {
  return {
    id,
    kind: "measurements",
    products: ["flow"],
    endpoints: sites ? { main: MAIN, sites } : { main: MAIN },
    parse: (feed, payloads, ctx) => {
      const out = emptyParseOutput();
      for (const payload of payloads["main"] ?? []) {
        const flow = parseFlows(feed, payload, sitesOf(ctx), flowContext(ctx));
        out.features.push(...flow.features);
        out.observations.push(...flow.observations);
        out.situations.push(...flow.situations);
      }
      return out;
    },
    ...(stream ? { stream } : {}),
  };
}

/** Ceiling on a streamed document's decoded bytes; matches the guard's byte cap. */
const MAX_DECODED_BYTES = maxFeedBytes();

/** Reads one document chunk by chunk; `close` throws when it cannot be read whole. */
interface DocumentReader {
  write(chunk: Buffer): void;
  close(): FlowOutput;
}

/**
 * Streams a DATEX II MeasuredData document (NDW's ~50 MB trafficspeed feed
 * recurs every minute) through a SAX parser, so the document is never
 * buffered whole nor held as a DOM: peak memory is the drafts plus a small
 * per-site accumulator. The body passes through the tee on its way, which
 * digests it (the same identity a buffered fetch gives it) and keeps it when
 * the whole document arrived, even if the parser then rejects it. Throws on a
 * truncated or unreadable document, so the last good publication stands.
 */
const streamed = (
  readerOf: (feed: RoadFeed, ctx: ParseContext) => DocumentReader,
): StreamingParse<RoadFeed> => ({
  async read(feed, input, ctx) {
    const reader = readerOf(feed, ctx);
    // The tee opens before the download starts: a stream that errors while the
    // tee is still being opened would have no listener yet.
    const { tee, finish } = await input.tee();
    let body: Readable;
    try {
      body = await input.open();
    } catch (err) {
      await finish(false);
      throw err;
    }
    body.on("error", (err) => tee.destroy(err));
    body.pipe(tee);
    let complete = false;
    try {
      let decoded = 0;
      for await (const chunk of tee) {
        decoded += (chunk as Buffer).length;
        if (decoded > MAX_DECODED_BYTES) {
          body.destroy();
          tee.destroy();
          throw new Error(`decoded stream exceeded ${MAX_DECODED_BYTES} bytes`);
        }
        reader.write(chunk as Buffer);
      }
      complete = true;
    } finally {
      body.destroy();
      await finish(complete);
    }
    return { output: flowParseOutput(reader.close()), payload: tee.digest() };
  },
});

const measuredDataStream = streamed((feed, ctx) => {
  const reader = measuredDataReader(feed, sitesOf(ctx), flowContext(ctx));
  return {
    write: reader.write,
    close() {
      const { failed, ...flow } = reader.close();
      if (failed) {
        throw new Error(
          `streaming parse failed for source ${feed.id} (partial/truncated document)`,
        );
      }
      return flow;
    },
  };
});

const TRAVEL_TIMES = "datex2-travel-times";

function travelTimeDocument(feed: RoadFeed, ctx: ParseContext): DocumentReader {
  const table = ctx.reference["sites"] as TravelTimeRoutes | undefined;
  if (table === undefined) throw new Error(`${feed.id}: no route table to place the times by`);
  return travelTimeReader(
    feedToSourceDescriptor(feed, new Date(ctx.fetchedAt)),
    TRAVEL_TIMES,
    table,
    { now: ctx.fetchedAt, tableOutdated: () => ctx.referenceOutdated?.("sites") },
  );
}

const FORMATS: FeedFormat<RoadFeed>[] = [
  {
    id: "sevas",
    kind: "situations",
    products: ["events", "conditions"],
    endpoints: { main: MAIN },
    parse: parseSevasFeed,
    reparseUnchanged: true,
    transactionalRoles: true,
    atomicCandidate: true,
    mayBeEmpty: true,
  },
  {
    id: "caltrans-cms",
    kind: "features",
    products: ["signs"],
    produces: { kinds: ["vms", "sign_face"], properties: ["vms.display"] },
    endpoints: { main: MAIN },
    parse: parseCaltransCms,
  },
  {
    id: "caltrans-lcs",
    kind: "situations",
    products: ["events", "conditions"],
    endpoints: { main: MAIN },
    parse: parseCaltransLcs,
    reparseUnchanged: true,
    transactionalRoles: true,
    atomicCandidate: true,
  },
  situations("datex2"),
  situations("open511"),
  situations("wzdx"),
  situations("geojson"),
  situations("cars"),
  situations("ibi511"),
  situations("ibi511-conditions"),
  situations("lta"),
  situations("gddkia"),
  situations("flatjson"),
  situations("trafikverket"),
  situations("autobahn"),
  situations("digitraffic"),
  situations("ohgo-events"),
  situations("vic-disruptions"),
  situations("wa-webeoc"),
  // Partial-snapshot CIFS drafts carry a retrieval TTL (freshness.expiresAt);
  // HTTP 304 must replay the last accepted payload so revalidated records renew
  // expiry, and transactionalRoles prevents a rejected poll from poisoning it.
  situations("cifs", { reparseUnchanged: true, transactionalRoles: true }),
  measurements(
    "datex2-measured",
    { required: false, decoders: ["datex2-sites", "france-comptage-csv"] },
    measuredDataStream,
  ),
  measurements("datex2-elaborated", { required: false, decoders: ["datex2-locations"] }),
  {
    ...measurements("fintraffic-tms", { required: true, decoders: ["fintraffic-stations"] }),
    alsoRequests: [FINTRAFFIC_SENSOR_CONSTANTS_URL],
  },
  measurements("webtris", { required: true, decoders: ["webtris-sites"] }),
  measurements("nyc-dot"),
  measurements("ohgo"),
  measurements("trafikverket-flow"),
  measurements("bonn"),
  measurements("informo"),
  measurements("lta-speedbands"),
  measurements("miv", { required: true, decoders: ["miv-config"] }),
  measurements("fdt"),
  measurements("hk-td", { required: true, decoders: ["hk-detector-csv"] }),
  measurements("geojson-flow"),
  measurements("bcn-trams", { required: true, decoders: ["bcn-trams-csv"] }),
  measurements("digitraffic-traffic-measurement"),
  {
    id: TRAVEL_TIMES,
    kind: "measurements",
    products: ["traveltimes"],
    produces: { kinds: ["travel_time_route"], properties: ["traffic.travel_time"] },
    endpoints: { main: MAIN, sites: { required: true, decoders: ["datex2-travel-time-routes"] } },
    parse(feed, payloads, ctx) {
      const [document, ...others] = payloads["main"] ?? [];
      // A second document would withdraw what the first one states.
      if (document === undefined || others.length > 0)
        throw new Error(`${feed.id}: one document of travel times is expected`);
      const reader = travelTimeDocument(feed, ctx);
      reader.write(document);
      return flowParseOutput(reader.close());
    },
    stream: streamed(travelTimeDocument),
  },
  {
    id: "cars-signs",
    kind: "features",
    products: ["signs"],
    produces: { kinds: ["vms", "sign_face"], properties: ["vms.display"] },
    endpoints: { main: MAIN },
    parse: parseCarsSigns,
  },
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
 * and the national formats) and measured traffic flow, with the Autobahn and
 * WZDx catalogue resolvers.
 */
export const roadsDomain: IngestDomain<RoadFeed> = defineIngestDomain<RoadFeed>({
  id: "roads",
  products: ROAD_PRODUCTS,
  feedShape: roadsFeedShape,
  formats: Object.fromEntries(FORMATS.map((format) => [format.id, format])),
  resolvers: [autobahnIndexResolver, wzdxRegistryResolver],
  lintFeed,
});
