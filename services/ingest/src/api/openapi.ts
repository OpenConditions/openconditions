import { RECORD_ID_MAX_BYTES } from "@openconditions/model";
import { z } from "zod";
import {
  AtQuery,
  CifsQuery,
  FeatureExportQuery,
  FeatureListQuery,
  FeatureQuery,
  GridQuery,
  LatestObservationQuery,
  OfferListQuery,
  RecordClassParam,
  SeriesQuery,
  SituationListQuery,
  StreamQuery,
  TraffQuery,
} from "./query.js";
import { COMAPS_TRAFF_PATH, TraffDownloadQuery } from "./traff-request.js";

/** One public route as the OpenAPI document describes it. */
export interface ApiRoute {
  /** The OpenAPI path, `{name}` for a path parameter. */
  path: string;
  operationId: string;
  summary: string;
  query?: z.ZodObject;
  params?: Record<string, z.ZodType>;
  /** Media types of a 200 response. */
  produces: readonly string[];
  /** Whether the route answers 404 for an unknown record. */
  notFound?: boolean;
  /** A public emitter: reads in the public scope even for the operator. */
  alwaysPublic?: boolean;
  /** When the route answers 503, beside {@link BUSY}. */
  unavailable?: string;
  /** What is too much for the route, where that is not {@link TOO_LARGE}; false where nothing is. */
  tooLarge?: string | false;
  /** False for an answer without an `ETag`, which nobody can ask about again. */
  tagged?: false;
}

/** Any answer can meet a server that has no room for it (`client-bounds.ts`). */
const BUSY =
  "The server holds as many answers as it can while their clients take them in; `Retry-After` says when to retry";
/** A read stops at a size, whatever its `limit` (`AnswerTooLarge`). */
const TOO_LARGE =
  "The records matched take more than one answer may hold; ask for a smaller limit, area or selection";

const RecordId = z
  .string()
  .min(1)
  .describe(
    `The full record ID (at most ${RECORD_ID_MAX_BYTES} UTF-8 bytes before URL encoding). Encode it as one path segment.`,
  );

/** How a JSON collection reads on-demand sources through, appended to its summary. */
const ACQUISITION =
  " Reads default to stored data. Only an authenticated operator GET with `acquisition=interactive` and an explicit `acquireSource` list can contact approved on-demand sources. This can disclose the area to publishers. Public, routing and history reads use stored data. An explicit `at` always disables acquisition.";
const ON_DEMAND =
  ACQUISITION +
  " An interactive read with `bbox` and a kind, property or domain an on-demand source produces, of the records this route lists, first fetches that source's stale grid cells inside its coverage, within its request limits, waiting up to `OPENCONDITIONS_ON_DEMAND_DEADLINE_MS` (default 3000); the response then carries `coverage: { partial, sources: [{ id, complete, reason?, action?, retryAfterSec?, empty?, stale? }] }`, `reason` one of `too_many_cells`, `limited`, `failed`, `deadline`, `unavailable` (this process may not ask the publisher now), `capped` (the publisher cut its answer), `partial` (some of its records could not be used) or `missing_configuration`. `action` names what would help where something does: ask for a `smaller_area`, `wait` (`retryAfterSec` seconds where that is known), `retry` at once, or have the `operator` configure the source. `empty` marks a source that answered and has nothing in the area, `stale` one whose earlier answer for part of it expired and was not renewed. `partial` is true when a source that could answer fell short; a source missing its configuration is listed with its reason but does not make the answer partial. An answer with `coverage` is not cached. Queries without `bbox` or with `cursor` or `since` never fetch. The `source` result filter can narrow acquisition. The allowlist never filters stored results. Coverage reports only sources that took part in the search.";

/** The record API: every route here is registered by `registerApiRoutes`. */
export const API_ROUTES: readonly ApiRoute[] = [
  {
    path: "/situations",
    operationId: "listSituations",
    summary:
      "Live situations as records, one page: those current at `at`, or with `from` (and `to`) those whose validity overlaps the window, ended ones included. `simplify` thins each returned geometry for drawing.",
    query: SituationListQuery,
    produces: ["application/json"],
  },
  {
    path: "/situations.geojson",
    operationId: "listSituationsGeoJson",
    summary: "Live situations as a GeoJSON FeatureCollection, one page.",
    query: SituationListQuery,
    produces: ["application/geo+json"],
    alwaysPublic: true,
  },
  {
    path: "/situations.jsonld",
    operationId: "listSituationsJsonLd",
    summary:
      "Live situations as GeoJSON-LD (schema.org and SOSA context), one page. Each feature's `id` is its record's `https://openconditions.org/id/` IRI; the record id stays in `properties.id`.",
    query: SituationListQuery,
    produces: ["application/ld+json"],
    alwaysPublic: true,
  },
  {
    path: "/traff.xml",
    operationId: "listSituationsTraff",
    summary:
      "A complete public TraFF 0.8 feed from one database snapshot, not paged. No cursor or limit parameters. At most 20,000 candidate situations and 32 MiB of UTF-8 XML; narrow bbox, source or time filters on 413. The feed withholds crowd reports without routing approval, vehicle-specific effects, unresolved directions and incomplete restrictions. Readers that honour event length can opt into partial speed limits. Missing direction uses TraFF's bidirectional default. Times have whole-second UTC precision.",
    query: TraffQuery,
    tooLarge:
      "More than 20,000 candidate situations or 32 MiB of XML; narrow bbox, source or time filters",
    produces: ["application/xml"],
    alwaysPublic: true,
  },
  {
    path: COMAPS_TRAFF_PATH,
    operationId: "downloadComapsTraff",
    summary:
      "Download a public TraFF 0.8 feed using a latitude-first bounding box. Downloads and subscriptions on this URL require a line and an event the pinned CoMaps reader recognises. Open-ended messages without a supplied expiry get a one-hour checkpoint.",
    query: TraffDownloadQuery,
    tooLarge: "The complete feed exceeds the resource limits. Request a smaller bbox.",
    unavailable: "The server is busy or a newer version arrived during the download. Retry later.",
    produces: ["application/xml"],
    alwaysPublic: true,
    tagged: false,
  },
  {
    path: "/cifs.xml",
    operationId: "listSituationsCifsXml",
    summary:
      "A complete public point-in-time CIFS v2 XML feed (`cifsv2.xsd`) from one database snapshot, not paged. No cursor, limit, simplify or historical from/to parameters. At most 20,000 candidate situations and 32 MiB of UTF-8 XML; narrow bbox, source or time filters on 413. Road closures require a complete, mandatory, confirmed, road-wide closure effect, explicit validity.start and a non-circular line up to 20 km; single-point alerts require explicit bilateral direction.",
    query: CifsQuery,
    tooLarge:
      "More than 20,000 candidate situations or 32 MiB of XML; narrow bbox, source or time filters",
    produces: ["application/xml"],
    alwaysPublic: true,
  },
  {
    path: "/cifs.json",
    operationId: "listSituationsCifsJson",
    summary:
      "A complete public point-in-time CIFS v2 JSON feed from one database snapshot, not paged, sharing the exact projection of `/cifs.xml`. No cursor, limit, simplify or historical from/to parameters. At most 20,000 candidate situations and 32 MiB of UTF-8 JSON; narrow bbox, source or time filters on 413.",
    query: CifsQuery,
    tooLarge:
      "More than 20,000 candidate situations or 32 MiB of JSON; narrow bbox, source or time filters",
    produces: ["application/json"],
    alwaysPublic: true,
  },
  {
    path: "/datex2/situations.xml",
    operationId: "listSituationsDatex",
    summary:
      'Live situations as a DATEX II v3 SituationPublication, one record per effect, one page; `Link: rel="next"` names the next. Not SRTI-profile-conformant.',
    query: SituationListQuery,
    produces: ["application/xml"],
    alwaysPublic: true,
  },
  {
    path: "/stream",
    operationId: "streamSituations",
    summary:
      "Server-sent events: the live matching public situations, then changes (`event: situation`) and removals (`event: remove`). A selection of more than 20,000 situations, or of more than the server's memory for streams, answers 413. One that grows past either later ends with `event: limit` and the reason; nothing is removed for it. Polls run 15 s after the preceding read/write cycle. Each connection starts a new replacement view; clients must clear that subscription on every successful open, including reconnects. Last-Event-ID is ignored; event IDs identify records, not replay cursors. No initial-completion marker or durable replay.",
    query: StreamQuery,
    produces: ["text/event-stream"],
    alwaysPublic: true,
    tooLarge:
      "More than 20,000 situations match, or more than the live streams may hold; ask for a smaller bbox, fewer kinds or one source",
    unavailable:
      "The instance serves as many live streams as it allows, has no memory left for another, or cannot read the situations at the moment; `Retry-After` says when to retry",
    tagged: false,
  },
  {
    path: "/situations/{id}",
    operationId: "getSituation",
    summary:
      "One situation, tombstoned or not (one that was erased, or is past its `freshness.expiresAt` at `at`, answers 404), with its evidence, the graph binding of its place (`binding`) and of each effect with a place or a direction of its own and of each ramp closure (`effectBindings`, by effect id). A binding is `{ status, confidence, directionMode, reason, boundAt }`; routing reads only `exact` and `likely`. `reason` (null when there is none) says why a location was not bound or was kept off routing, e.g. `no_candidates`, `conflicting_direction` (the stated direction contradicts the location; nothing bound) `direction_undecided` (one direction is stated but the geometry cannot tell which carriageway) or `no_slip_road` (a ramp closure whose path has no slip road; nothing bound).",
    query: AtQuery,
    params: { id: RecordId },
    produces: ["application/json"],
    notFound: true,
  },
  {
    path: "/features",
    operationId: "listFeatures",
    summary:
      "Live features as records, one page (the limit counts features); `canonical=1` serves one feature per cluster of linked features under its canonical id. Components only with `expand=components`; `expand=latest` adds `latest` (each feature's readings in effect, by feature id) and `expand=offers` adds `offers` (each feature's live offers, by feature id). A reading is `{ property, componentKey?, qualifiers?, result, phenomenonTime, validUntil?, source, provenance, contributors? }`; `provenance` is the captured credit snapshot `{ sourceId, attribution, upstream?, mergedSources?: [{ source, recordId, attribution, upstream? }] }`, containing no reporter, raw references or private evidence; it is independent of feature and catalogue metadata. A fused reading lists the sources it was fused from in `contributors`. The operator reads `@fused`, the fusion of every source; the public scope reads a fusion of public sources only: `@fused` when every contributor is public, else `@fused-public`, and none when no contributor is public." +
      ON_DEMAND,
    query: FeatureListQuery,
    produces: ["application/json"],
  },
  {
    path: "/features.geojson",
    operationId: "listFeaturesGeoJson",
    summary:
      "Live features as a GeoJSON FeatureCollection, one page. `expand` takes components only: latest and offers are ignored.",
    query: FeatureExportQuery,
    produces: ["application/geo+json"],
    alwaysPublic: true,
  },
  {
    path: "/features.jsonld",
    operationId: "listFeaturesJsonLd",
    summary:
      "Live features as GeoJSON-LD (schema.org and SOSA context), one page. Each feature's `id` is its record's `https://openconditions.org/id/` IRI; the record id stays in `properties.id`. `expand` takes components only: latest and offers are ignored.",
    query: FeatureExportQuery,
    produces: ["application/ld+json"],
    alwaysPublic: true,
  },
  {
    path: "/features/{id}",
    operationId: "getFeature",
    summary:
      "One feature, tombstoned or not (one that was erased, or is past its `freshness.expiresAt` at `at`, answers 404), with its components and the canonical cluster it belongs to; a canonical id serves the cluster's canonical feature." +
      ACQUISITION +
      " An interactive lookup can refresh each expired on-demand member from its own source and cell within one search budget. When present, `coverage` reports the result even on a 404. `expand=latest` adds `latest`, its readings in effect (shaped as in `/features`; a fused reading names its contributing sources in `contributors`), and `expand=offers` adds `offers`, its live offers.",
    query: FeatureQuery,
    params: { id: RecordId },
    produces: ["application/json"],
    notFound: true,
  },
  {
    path: "/offers",
    operationId: "listOffers",
    summary: `Live offers (tariffs) as records, one page.${ON_DEMAND}`,
    query: OfferListQuery,
    produces: ["application/json"],
  },
  {
    path: "/offers/{id}",
    operationId: "getOffer",
    summary:
      "One offer, tombstoned or not; one that was erased, or is past its `freshness.expiresAt`, answers 404.",
    params: { id: RecordId },
    produces: ["application/json"],
    notFound: true,
  },
  {
    path: "/observations/latest",
    operationId: "listLatestObservations",
    summary:
      "The reading in effect of every matching series, one page; `canonical=1` serves fused readings where several sources or the crowd report a property: `@fused`, fused from every source, for the operator; in public scope a fusion of public sources only (`@fused` when every contributor is public, else `@fused-public`). `source=@fused` and `source=@fused-public` follow the request's scope the same way." +
      ON_DEMAND,
    query: LatestObservationQuery,
    produces: ["application/json"],
  },
  {
    path: "/observations/grid",
    operationId: "getObservationGrid",
    summary:
      "The current numeric readings of one property in `bbox` since an instant, aggregated per cell of `cellDeg` degrees: `{ cells: [lon, lat, count, sum, max][], sources, cell_contributors: [{ longitude, latitude, native_sources, sources?, contributors?, lineage_complete }] }`, each cell at its centre. The numeric tuples and collection sources remain unchanged; cell_contributors contains exact admitted native feed IDs, known captured canonical parent credits (including mandatory notices), and a lineage_complete diagnostic for each cell, in the same sorted order. Partial cells retain known credits with lineage_complete false; wholly unknown cells omit canonical sources and contributors. The public scope counts neither a restricted source's readings nor readings whose licence is not public. A box of more than 50,000 cells answers 400.",
    query: GridQuery,
    produces: ["application/json"],
  },
  {
    path: "/observations",
    operationId: "getSeries",
    summary:
      "One series over a range: raw readings within the property's raw retention, hourly or daily rollups beyond it (or as `resolution` asks), oldest first, one page. Raw records carry their own immutable historical provenance. Each rollup includes `provenance` (the distinct captured publisher/rights snapshots of its samples) and `lineageComplete`; incomplete or non-public buckets are withheld from public scope. With rollups, `through` is the instant up to which periods are summarised: a later one is not there yet. `X-Data-License` lists only licences of returned records/buckets, including stated upstream licences. A series that keeps no history (a lane's or a vehicle class's) answers 400: its reading in effect is at `/observations/latest`.",
    query: SeriesQuery,
    produces: ["application/json"],
    notFound: true,
  },
  {
    path: "/history/{class}/{id}",
    operationId: "getHistory",
    summary: "A record's revisions, oldest first: what changed and the record as it stood.",
    params: { class: RecordClassParam, id: RecordId },
    produces: ["application/json"],
    notFound: true,
  },
  {
    path: "/taxonomy",
    operationId: "getTaxonomy",
    summary: "The running registry: domains, kinds, types, properties, effects, vocabularies.",
    produces: ["application/json"],
    tooLarge: false,
    tagged: false,
  },
  {
    path: "/schemas/{path}",
    operationId: "getSchema",
    summary: "A generated JSON Schema of the running registry; `index.json` lists them.",
    params: { path: z.string().min(1).describe("e.g. index.json or situation/incident@1.json") },
    produces: ["application/schema+json"],
    notFound: true,
    tooLarge: false,
    tagged: false,
  },
  {
    path: "/coverage",
    operationId: "getCoverage",
    summary:
      "Live records per country, subdivision, class, kind and access mode, counted as the list of each class gives them by default (none that ended, was cancelled or expired), and live series per property, with the sources behind them. Requests of a scope share one count for up to half a minute, made at `generatedAt`; a change to what the instance may show begins a new one. The public scope neither counts nor names a restricted source.",
    produces: ["application/json"],
  },
  {
    path: "/sources",
    operationId: "listSources",
    summary:
      "The feeds this instance serves, by id: name, source format (`format`) and `qualifier` where the feed has one, licence (`license`, the permission policy ID, and `licensing`, captured scoped definitions and notices), attribution, homepage, terms (url, review date and note), the `notice` the publisher requires to accompany any display of its data, rights, and coverage (the ISO 3166 `countries` a feed covers, or the `bbox` an on-demand feed answers for; a global one covers the world), for crediting and disclosing them and for knowing which areas a feed stands for. A camera feed whose stills a consumer may proxy lists their hosts in `imageHosts` (an exact host, `*.domain`, or `host/path/`). Catalogue children are credited through their parent; disabled feeds are left out. A restricted feed is listed and marked `restricted` (its records are withheld from the public scope, the entry is metadata). The list is the same in both scopes; `scope` (`public` or `operator`) names the scope the request was served in, so a consumer knows whether the restricted feeds' records reach it. `crowd` credits the instance's crowd reports, which are no feed: `{ id: \"crowd\", name, license, licensing, url?, rights }`, for the readings and contributor lists naming the source `crowd` (crowd readings stay on the instance that landed them; a crowd record, a federated one included, carries its own credit in `provenance.attribution`).",
    produces: ["application/json"],
    tooLarge: false,
  },
  {
    path: "/openapi.json",
    operationId: "getOpenApi",
    summary: "This document.",
    produces: ["application/json"],
    tooLarge: false,
    tagged: false,
  },
];

const PublishBbox = z
  .string()
  .describe("west,south,east,north in WGS84 degrees, west not greater than east");
const PublishAt = z
  .string()
  .describe("The ISO 8601 instant the effects are evaluated at; default now");

/** How a routing or speed product credits its sources, appended to its summary. */
const LICENSE_HEADER =
  " `X-Data-License` lists the licences of the rows served (`unknown` when there are none).";

/**
 * The routing, speed and status products: every route here is registered by
 * `registerPublishRoutes`. Each reads in the request's scope: the public
 * scope drops a restricted source's rows and rows whose licence is not
 * public, the operator scope serves every row.
 */
export const PUBLISH_ROUTES: readonly ApiRoute[] = [
  {
    path: "/feeds/status",
    operationId: "getFeedStatus",
    summary:
      "The feeds of the catalogue with their operational status: `{ schemaVersion, instanceId, collectedAt, graph, selection?, feeds }`. `graph` is the road graph's `{ generation, status, regions }` (`status` one of `ready`, `partial`, `missing`, `unknown`). Each feed has its id, name, domain, credential flags (`hasCredentials`, `missingCredentials` by name, never a value), `selectionState`, cadence, freshness window and rights, its durable poll status (`lastError`, the text of the last failure, for operators only), `endpoints` with one entry for each of its endpoints once it was polled (`acceptedAt`, when all it says of the feed was last accepted, `standsUntil`, when the first part of what it vouches for lapses, and `nextRequestAt`, from when it may be asked again, which an instant in the past says is due), and `binding` metrics where its events bind to the road graph; discovered catalogue children and disabled feeds (`state: disabled`, `disabledReason`) are listed too. `acquisition` says whether this instance may contact the feed's publisher: `approved`, `paused` (approved, and standing still by the operator's decision), `withdrawn` (approved, and standing still since the publisher of its importer withdrew that), `recovering` (approved, and standing still until the restored instance is resumed), `unused` (approved, and standing still since what is selected of it serves nothing it is collected for), `received` (approved, and standing still since the feed is read from a peer), `review_required` (selected, and its review is missing or outdated), `not_selected`, `disabled` or `unavailable`. `worker` marks a feed another ingest process polls, with the credential status that process recorded; `hasCredentials` and `missingCredentials` are the primary's. For operators, `review` on a selected feed, and on each feed the `review` parameter names, holds what an approval covers, the `required` review that gives it and the `changes` since the last one, and the top-level `selection` the selected feeds with those that wait for a review (`waiting`), have a use held back (`held`), stand still (`blocked`) or cannot be had (`unavailable`), and `instance` the committed revision with what each process took up, runs and could not. Also for operators, `speedCoverage` reports distinct flow stations at the last speed refresh, including reasons for unusable speeds (`notFresh`) and match failures (`unmatched`), selected speeds and public and operator routing eligibility. Where the operator opted in to routing on travel times, `travelTimeCoverage` reports what became of each route of a travel-time feed: supplying a routing speed (`routing`, `publicRouting`) or `withheld` by reason.",
    query: z.object({
      review: z
        .string()
        .describe(
          "Comma-separated ids of feeds not selected whose review an operator wants to read",
        )
        .optional(),
    }),
    produces: ["application/json"],
    tooLarge: false,
    tagged: false,
  },
  {
    path: "/valhalla/exclusions.json",
    operationId: "getValhallaExclusions",
    summary:
      "The bound closures in effect at `at` inside `bbox` as Valhalla exclusions, with the routing evidence they come from (`routing_evidence`, as `/segments/conditions.json` serves it). Only `exact` and `likely` bindings are read. Valhalla takes few points, so at most 45 are given: each closure gets one before any gets a second, and `omitted_closures` names the conditions left without." +
      LICENSE_HEADER,
    query: z.object({ bbox: PublishBbox, at: PublishAt.optional() }),
    produces: ["application/json"],
  },
  {
    path: "/segments.geojson",
    operationId: "listSegmentsGeoJson",
    summary:
      "The directed road segments inside `bbox` as a GeoJSON FeatureCollection, those with a speed first. It holds at most 20,000 and says `truncated: true` if the box has more. There is a feature per measured interval or counter, clipped to from_fraction and to_fraction in travel order. Each carries its current fused speed, level of service and confidence where available, and per field the sources and contributors behind it. A speed to which a source contributed that is withheld from the scope is left out: the segment keeps its geometry without speed properties." +
      LICENSE_HEADER,
    query: z.object({ bbox: PublishBbox }),
    produces: ["application/geo+json"],
  },
  {
    path: "/segments/speed-ways.csv",
    operationId: "getSegmentSpeedWays",
    unavailable: "The inventory exceeds 250,000 way IDs. No partial list is served.",
    summary:
      "OSM way IDs of matched speed links and opted-in travel-time routes, including those without a usable speed. The single column way_id holds up to 250,000 distinct IDs. Public requests exclude restricted inputs. Use only for indexing, never as evidence of a current speed." +
      LICENSE_HEADER,
    produces: ["text/csv"],
    tagged: false,
  },
  {
    path: "/segments/speed.csv",
    operationId: "getSegmentSpeedCsv",
    unavailable:
      "The complete speed CSV exceeds 32 MiB or the router geometry limits. No partial feed is served.",
    summary:
      "Measured speeds per directed interval. Every row includes from_fraction, to_fraction and shape (longitude latitude pairs separated by semicolons, empty for whole ways). Point readings, estimates and, in public scope, restricted speeds are omitted. Where the operator opted in, speeds derived from travel times follow the measured ones on ways without a measured link." +
      LICENSE_HEADER,
    query: z.object({
      coverage: z
        .literal("1")
        .optional()
        .describe(
          "Request valid_until_ms and speed_sites. Each measured or derived speed expires at valid_until_ms in Unix milliseconds. The speed_sites field gives the native speed source, refresh time in Unix milliseconds and semicolon-separated response-local station numbers, separated by colons. Empty without station evidence.",
        ),
    }),
    produces: ["text/csv"],
  },
  {
    path: "/segments/profiles.json",
    operationId: "getSegmentProfiles",
    unavailable:
      "The complete profiles JSON exceeds 64 MiB, 65,536 profiles or the router geometry or structure limits. No partial feed is served.",
    summary:
      "The weekly speed profile of every directed segment that has one: `[{ way_id, dir, free_flow_kph, constrained_kph, hourly, lineage_version, native_sources, contributors, lineage_complete }]`. `hourly[dow * 24 + hour]` is the speed in km/h (null where no bucket exists), Sunday first, in the segment's region-local time. A stretch is left out whole when any of its buckets was built from a source withheld from the scope or, in the public scope, from no recorded source." +
      LICENSE_HEADER,
    query: z.object({
      coverage: z
        .literal("1")
        .optional()
        .describe(
          "Include measured stretches. Partial profiles carry from_fraction, to_fraction and geometry (longitude and latitude pairs in travel order). This view requires a positive free-flow speed.",
        ),
    }),
    produces: ["application/json"],
  },
  {
    path: "/segments/conditions.json",
    operationId: "getSegmentConditions",
    summary:
      "The bound effects in effect at `at`, optionally inside `bbox`, one row per effect keyed by directed OSM way spans, with each row's routing evidence (source, licence, attribution, rights, freshness and validity). Only `exact` and `likely` bindings are read." +
      LICENSE_HEADER,
    query: z.object({
      bbox: PublishBbox.optional(),
      at: PublishAt.optional(),
      scheduled: z
        .literal("1")
        .optional()
        .describe(
          "Also return scheduled_closures for future crossings. Evaluate each closure at the time the vehicle reaches it. Only conditions describes current effects.",
        ),
    }),
    produces: ["application/json"],
  },
];

/** A zod schema's request-side JSON Schema, without the meta keys a parameter does not take. */
function inputSchema(schema: z.ZodType): Record<string, unknown> {
  const { $schema: _, ...rest } = z.toJSONSchema(schema, { io: "input", unrepresentable: "any" });
  return rest as Record<string, unknown>;
}

function parameters(route: ApiRoute): unknown[] {
  const out: unknown[] = [];
  for (const [name, schema] of Object.entries(route.params ?? {})) {
    const json = inputSchema(schema);
    out.push({ name, in: "path", required: true, schema: json, description: json["description"] });
  }
  if (route.query) {
    const json = inputSchema(route.query) as {
      properties?: Record<string, Record<string, unknown>>;
      required?: string[];
    };
    for (const [name, schema] of Object.entries(json.properties ?? {})) {
      out.push({
        name,
        in: "query",
        required: json.required?.includes(name) ?? false,
        schema,
        ...(schema["description"] ? { description: schema["description"] } : {}),
      });
    }
  }
  return out;
}

const traffSubscription = {
  operationId: "traffSubscription",
  summary: "Subscribe to public TraFF 0.8 messages and poll for changes",
  description:
    "POST a UTF-8 XML request without query parameters. Use GET_CAPABILITIES, SUBSCRIBE, POLL, SUBSCRIPTION_CHANGE, HEARTBEAT or UNSUBSCRIBE. Supply the returned subscription_id after subscribing. Each filter bbox uses south west north east. The first feed is complete. Apply subsequent messages by ID, removing cancellations. Resubscribe on SUBSCRIPTION_UNKNOWN.",
  security: [{}],
  requestBody: {
    required: true,
    content: {
      "application/xml": {
        schema: { type: "string" },
        example:
          '<request operation="SUBSCRIBE"><filter_list><filter bbox="60 24 61 25"/></filter_list></request>',
      },
      "text/xml": { schema: { type: "string" } },
    },
  },
  responses: {
    "200": {
      description:
        "Check the XML response status, including INVALID, SUBSCRIPTION_REJECTED, SUBSCRIPTION_UNKNOWN, PUSH_REJECTED and INTERNAL_ERROR. An OK poll can contain an empty feed.",
      content: { "application/xml": { schema: { type: "string" } } },
    },
    "401": { description: "Invalid operator token" },
    "413": { description: "Request exceeds 64 KiB" },
    "415": { description: "Expected application/xml or text/xml" },
    "429": { description: "Rate limit reached" },
  },
};

/** The record API's version: it changes with the API, not with each release of the service. */
const API_VERSION = "1.1.0";

/**
 * The OpenAPI 3.1 document of the record API and the routing, speed and
 * status products, generated from the record routes' own request schemas.
 */
export function openApiDocument() {
  const paths: Record<string, unknown> = {};
  for (const route of [...API_ROUTES, ...PUBLISH_ROUTES]) {
    paths[route.path] = {
      get: {
        operationId: route.operationId,
        summary: route.summary,
        parameters: parameters(route),
        // Anonymous reads are the public scope; the operator token widens
        // every route but the public emitters.
        security: route.alwaysPublic ? [{}] : [{}, { operatorToken: [] }],
        responses: {
          "200": {
            description: "OK",
            content: Object.fromEntries(route.produces.map((type) => [type, {}])),
          },
          ...(route.tagged === false
            ? {}
            : {
                "304": {
                  description:
                    "What `If-None-Match` names still stands. In public scope every answer here has an `ETag` and has to be asked about before each use",
                },
              }),
          ...(route.query || route.params ? { "400": { description: "Invalid request" } } : {}),
          "401": {
            description:
              "A bearer token other than the configured operator token (with none configured, a bearer token reads in public scope)",
            content: { "application/json": {} },
          },
          ...(route.notFound ? { "404": { description: "No such record, series or schema" } } : {}),
          ...(route.tooLarge === false
            ? {}
            : {
                "413": {
                  description: route.tooLarge ?? TOO_LARGE,
                  content: { "application/json": {} },
                },
              }),
          // Every route but the health probe is rate-limited, the operator exempt.
          "429": {
            description: "The client's rate limit is spent; `Retry-After` says when to retry",
            content: { "application/json": {} },
          },
          "503": {
            description: [route.unavailable, BUSY].filter(Boolean).join(". "),
            content: { "application/json": {} },
          },
        },
      },
      ...(route.path === "/traff.xml" ? { post: traffSubscription } : {}),
      ...(route.path === COMAPS_TRAFF_PATH
        ? {
            post: {
              ...traffSubscription,
              operationId: "comapsTraffSubscription",
              summary: "Subscribe to public TraFF messages supported by the CoMaps reader",
            },
          }
        : {}),
    };
  }
  return {
    openapi: "3.1.0",
    info: {
      title: "OpenConditions",
      version: API_VERSION,
      description:
        "Road conditions as model records, and the routing, speed and status products built from them. Collections come in pages: send `next` back as `cursor`, as it was, until it is null. What a cursor says is no part of this API. GET /traff.xml returns one complete bounded feed or 413 when filters must be narrowed. POST /traff.xml supports subscriptions. A request without a bearer token reads in the public scope, which withholds restricted sources and licences that are not public; the operator token reads in the operator scope, which withholds only what may not be displayed or, for products of several sources, derived. The emitters always read in the public scope. Paths never break: a path keeps its meaning, and its responses gain members but never lose or change one. A breaking change gets a new path, and the old path keeps its contract.",
    },
    components: {
      securitySchemes: {
        operatorToken: {
          type: "http",
          scheme: "bearer",
          description:
            "The instance's `OPENCONDITIONS_OPERATOR_TOKEN`: grants operator scope and skips the public HTTP rate limit. Interactive searches still have request budgets.",
        },
      },
    },
    paths,
  };
}
