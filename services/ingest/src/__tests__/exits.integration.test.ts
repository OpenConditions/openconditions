import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Grid, SOURCE_EXITS } from "@openconditions/core";
import { SecretsKey } from "@openconditions/core/server";
import {
  heldGrants,
  landCurrentPage,
  nextPageRequest,
  PROTOCOL_VERSION,
  type PublisherContext,
  readCurrentPage,
  readEvents,
  requestGrants,
  Selection,
  switchAuthority,
  takeGrants,
} from "@openconditions/federation";
import { effectiveRights } from "@openconditions/ingest-framework";
import { schemaVersions } from "@openconditions/model";
import { readRecordArchive } from "@openconditions/publishers";
import { RESOLVER_VERSION } from "@openconditions/road-network";
import { refreshOutdatedFusions, syncEventPublication, syncSources } from "@openconditions/storage";
import {
  createTestDatabase,
  type StoredPermissions,
  setPermissions,
  TEST_SECRETS_KEY,
  type TestDatabase,
} from "@openconditions/test-database";
import Fastify from "fastify";
import type postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { z } from "zod";
import { registerApiRoutes } from "../api/routes.js";
import { registerScope } from "../api/scope.js";
import { FeedStatusStore } from "../feed-status.js";
import { buildDailyArchive, pruneWithdrawnArchives } from "../pipeline/archive-build.js";
import { deriveBaselines } from "../pipeline/baseline-derive.js";
import { loadBaselineMap } from "../pipeline/baseline-store.js";
import { deriveSegmentProfiles } from "../pipeline/segment-profile.js";
import { refreshSegmentSpeed } from "../pipeline/segment-speed.js";
import { bindTravelTimeRoutes } from "../pipeline/travel-time-match.js";
import { registerPublishRoutes } from "../publish-routes.js";
import { REPO_CATALOG } from "./helpers/catalog.js";
import { facilitiesRegistry, NOW, STATION, TWIN, writeFacilities } from "./helpers/facilities.js";
import {
  bindSite,
  seedSpeedHour,
  siteKey,
  writeSiteFeature,
  writeSiteReadings,
} from "./helpers/flow-series.js";
import { mvtProperties } from "./helpers/mvt-properties.js";
import { readWholeOutbox } from "./helpers/read-outbox.js";
import { bindSituation, registry, situationDraft, writeSituations } from "./helpers/situations.js";
import { seedTravelTimeSource, writeRoutes } from "./helpers/travel-times.js";

/**
 * Every way data leaves this instance or is worked into something else,
 * against every use a source's policy can deny. The table says which uses each
 * way exercises, apart from the rules the code goes by, and every route the
 * service answers has to be in it.
 */
type SelectionInput = z.input<typeof Selection>;
type Use = "display" | "redistribute" | "derive" | "retain";
const USES: readonly Use[] = ["display", "redistribute", "derive", "retain"];

const INSTANCE = "maps.example.org";
const PEER = "test.local";
const EVENTS = "xx-exits-events";
const FLOW = "xx-exits-flow";
const TIMES = "xx-exits-traveltimes";
const OFFERS = "nl-ndw-truck-parking";
/** The site of the flow feed, its readings' subject. */
const SITE = `oc:feature:${FLOW}:a`;
const RECORD = `oc:situation:${EVENTS}:s1`;
const QUEUE = `oc:situation:${FLOW}:a:congestion`;
const TOKEN = "operator-token-of-the-exit-suite-0123456789";
const OPERATOR = { authorization: `Bearer ${TOKEN}` };
const GENERATION = "graph-exits";
/** The instant the speeds are read at, which the routing outputs take from the database. */
const live = new Date(Math.floor(Date.now() / 60_000 - 1) * 60_000).toISOString();
const enc = encodeURIComponent;

/** This instance, which publishes, and another that reads the same source from it. */
let ours: TestDatabase;
let reader: TestDatabase;
let sql: postgres.Sql;
let app: ReturnType<typeof Fastify>;
let readerApp: ReturnType<typeof Fastify>;
/** The routes the services under test registered, and those the table reads. */
const routes = new Set<string>();
const ANSWERED = new Set<string>();

const source = (id: string, product: string) => ({
  id,
  domain: "roads",
  format: "datex2",
  product,
  tier: "authoritative",
  country: "DE",
  operator: id,
  license: "CC0-1.0",
  attribution: id,
  rights: effectiveRights("CC0-1.0"),
  restricted: false,
  cadenceSec: 60,
  freshnessWindowSec: 3600,
});

/** A full closure on the test segment which holds whenever it is read. */
const closure = (local: string, id: string, over: object = {}) =>
  situationDraft(
    local,
    {
      validity: { status: "active", start: "2026-09-06T08:00:00Z" },
      provenance: {
        origin: "feed",
        sourceId: id,
        sourceFormat: "datex2",
        accessMode: "bulk",
        recordId: local,
        attribution: { provider: id, license: "CC0-1.0" },
        privacy: { class: "authoritative" },
      },
      ...over,
    },
    id,
  );

/** Every use granted, as a record states it of itself. */
const GRANTED = {
  source_redistribution: "yes",
  derived_redistribution: "yes",
  commercial_use: "yes",
  retention: "yes",
  attribution_required: "no",
  reviewed_at: NOW,
  evidence_origin: "stored grant",
  evidence_version: "1",
};

/** What a poll of the flow feed works out of its speeds. */
const queue = () => ({
  ...closure("a:congestion", FLOW),
  kind: "congestion",
  type: "congestion",
  subtype: "queuing",
  effects: [],
  details: { kind: "congestion", v: 1, los: "queuing" },
  provenance: {
    ...(closure("a:congestion", FLOW)["provenance"] as object),
    origin: "derived",
    derivedFrom: {
      records: [{ class: "feature", id: `oc:feature:${FLOW}:a` }],
      method: "los_threshold",
      version: "1",
    },
  },
});

async function seedRoads() {
  await sql`INSERT INTO conditions.road_graph_state
    (singleton,generation,status,regions,highway_classes,pbf_provenance,imported_at,activated_at)
    VALUES (true,${GENERATION},'ready','[]','["motorway"]','[]',now(),now())`;
  for (const [way, from, to] of [
    [1, 5.1, 5.11],
    [2, 5.2, 5.21],
  ] as const) {
    await sql`INSERT INTO conditions.osm_road (way_id,geom,highway,oneway,region,imported_at)
      VALUES (${way}, ST_GeomFromText(${`LINESTRING(${from} 52,${to} 52)`},4326),'motorway',true,'nl',now())`;
    await sql`INSERT INTO conditions.road_segment
      (segment_id,way_id,dir,geom,highway,ref,length_m,min_zoom,free_flow_kph,computed_at)
      SELECT ${`${way}:f`},${way},'f',geom,highway,'A1',ST_Length(geom::geography),5,100,now()
        FROM conditions.osm_road WHERE way_id = ${way}`;
  }
}

async function seedSpeeds() {
  const geometry = { type: "Point" as const, coordinates: [5.1, 52] as [number, number] };
  await writeSiteReadings(sql, FLOW, [{ site: "a", geometry, at: live, speed: 40 }], live, {});
  await seedSpeedHour(sql, FLOW, "a", Array(30).fill(90), new Date(Date.parse(live) - 3_600_000));
  await bindSite(sql, siteKey(FLOW, "a"), "1:f", live, 0, 1);
  await writeRoutes(
    sql,
    TIMES,
    [{ route: "r1", line: [5.2, 5.21], lengthM: 687, seconds: 687 / 20, at: live }],
    live,
  );
  await bindTravelTimeRoutes(sql, () => live);
}

/** The jobs that work sources into products or copies, run as the scheduler does. */
async function derive() {
  await keepANight();
  await refreshSegmentSpeed(sql, () => live, { travelTimes: true });
  await deriveSegmentProfiles(sql, () => live, { minSamples: 1 });
  await sql`DELETE FROM conditions.sensor_baseline`;
  await deriveBaselines(sql, { minSamples: 1 });
  await refreshOutdatedFusions(sql, {
    registry: facilitiesRegistry,
    instanceId: INSTANCE,
    now: () => NOW,
  });
}

const outbox = () => readWholeOutbox(sql, live);
/** An entry that ends a record says nothing of it. */
const updates = (items: readonly { operation: string }[]) =>
  items.filter((i) => i.operation !== "delete");

const publisher = (): PublisherContext => ({
  sql,
  key: SecretsKey.parse(TEST_SECRETS_KEY),
  origin: PEER,
  now: () => live,
  offerTo: () => ({}),
});

/** What a peer that asks for a source is sent of it now: its current records and its events. */
async function pulled(id: string): Promise<string> {
  const selection = { source: id, coverage: { situation: "events" as const } };
  const [answer] = (await requestGrants(publisher(), INSTANCE, [selection])).results;
  if (answer === undefined || !("granted" in answer)) return "";
  const { grant, generation, epoch } = answer.granted;
  const ref = {
    protocol: PROTOCOL_VERSION as typeof PROTOCOL_VERSION,
    origin: INSTANCE,
    audience: PEER,
    grant,
    generation,
    epoch,
  };
  const current = await readCurrentPage(publisher(), INSTANCE, {
    type: "CurrentRequest",
    ...ref,
    walk: randomUUID(),
    page: 1,
  });
  const events = await readEvents(publisher(), INSTANCE, { type: "EventsRequest", ...ref });
  if (!current.ok || !events.ok) throw new Error("the grant was refused");
  // An end names the record and says nothing of it.
  const told = events.value.events.filter((e) => "record" in e);
  return JSON.stringify([current.value.page, told]);
}

/** What the reader asks of this instance: its events, and a flow feed's sites and readings. */
const SHARED: readonly SelectionInput[] = [
  { source: EVENTS, coverage: { situation: "current" } },
  {
    source: FLOW,
    coverage: { feature: "current", observation: "current" },
    properties: ["traffic.speed"],
  },
  { source: OFFERS, coverage: { offer: "current" } },
];

/** What the reader's own catalogue knows of them. */
const CATALOGUE = [source(EVENTS, "events"), source(FLOW, "flow"), source(OFFERS, "parking")];

/** Lands the shared sources at the reader, as its federation service would. */
async function shareWithReader() {
  const receiver = {
    sql: reader.sql,
    registry,
    localInstanceId: INSTANCE,
    now: () => live,
    peerVersions: schemaVersions(registry),
  };
  const selections = SHARED.map((wanted) => Selection.parse(wanted));
  const answer = await requestGrants(publisher(), INSTANCE, selections);
  await takeGrants(
    receiver,
    PEER,
    selections.map((selection) => ({ selection })),
    answer,
  );
  for (const waiting of await heldGrants(reader.sql, PEER)) {
    const next = await nextPageRequest(receiver, waiting);
    const read = await readCurrentPage(publisher(), INSTANCE, next!.request);
    if (!read.ok) throw new Error(JSON.stringify(read.refusal));
    const page = JSON.parse(JSON.stringify(read.value.page)) as typeof read.value.page;
    const landed = await landCurrentPage(receiver, next!.grant, next!.request, page);
    if (landed.status !== "landed" || !landed.done) throw new Error(JSON.stringify(landed));
  }
}

const archiveRows = async (file: string): Promise<string> => {
  const rows: unknown[] = [];
  for await (const page of readRecordArchive(file)) rows.push(...page);
  return JSON.stringify(rows);
};

async function archived(db = sql): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "oc-exits-"));
  try {
    const built = await buildDailyArchive(db, { outputDir: dir, now: () => new Date(live) });
    return await archiveRows(built!.situation.path);
  } finally {
    await rm(dir, { recursive: true });
  }
}

/** Where an earlier night's files lie, which stay and are served until they are pruned. */
let nights: string;
const keepANight = () =>
  buildDailyArchive(sql, { outputDir: nights, now: () => new Date(live) }).then(
    (built) => built!.situation.path,
  );

/** What the kept files hold once what was withdrawn since has left them, as after every denial. */
async function kept(): Promise<string> {
  await pruneWithdrawnArchives(sql, nights);
  return archiveRows(join(nights, "archive-situation.parquet"));
}

/** What a live stream first sends. */
async function streamed(): Promise<string> {
  const { port } = app.server.address() as { port: number };
  const stop = new AbortController();
  const res = await fetch(`http://127.0.0.1:${port}/stream`, { signal: stop.signal });
  const chunks = res.body!.getReader();
  let text = "";
  const deadline = Date.now() + 1000;
  while (!text.includes(RECORD) && Date.now() < deadline) {
    const next = await Promise.race([
      chunks.read(),
      new Promise<undefined>((r) => setTimeout(r, 300)),
    ]);
    if (next === undefined || next.done) break;
    text += Buffer.from(next.value).toString();
  }
  stop.abort();
  return text;
}

/** The attributes of the traffic tile over the test segments. */
async function tile(): Promise<string> {
  const n = 2 ** 12;
  const x = Math.floor(((5.1 + 180) / 360) * n);
  const lat = (52 * Math.PI) / 180;
  const y = Math.floor(((1 - Math.asinh(Math.tan(lat)) / Math.PI) / 2) * n);
  const [row] = await sql<{ mvt: Buffer }[]>`
    SELECT conditions.segment_flow(12, ${x}, ${y}, '{}'::json) AS mvt`;
  return JSON.stringify(mvtProperties(row!.mvt));
}

const stored = async (query: postgres.PendingQuery<postgres.Row[]>) => JSON.stringify(await query);

interface Exit {
  name: string;
  /** What it does with a source's data. */
  uses: readonly Use[];
  /** What it gives out now, as text. */
  read: () => Promise<string>;
  /** What of a source's data that text then holds. */
  shows: string;
  /** It gives out what a peer sent. */
  received?: boolean;
}

const PUBLIC: readonly Use[] = ["display", "redistribute"];
const PRIVATE: readonly Use[] = ["display"];

/** The service of this instance, which received nothing. */
const publishing = () => app;

/** A route in both scopes. Answering 404 is showing nothing. */
function route(
  path: string,
  url: string,
  shows: string,
  {
    also = [],
    scopes = ["public", "operator"],
    at = publishing,
  }: {
    also?: readonly Use[];
    scopes?: readonly ("public" | "operator")[];
    at?: () => typeof app;
  } = {},
): Exit[] {
  ANSWERED.add(path);
  return scopes.map((scope) => ({
    name: `${path} for ${scope === "public" ? "anyone" : "the operator"} (${shows})`,
    uses: [...(scope === "public" ? PUBLIC : PRIVATE), ...also],
    shows,
    received: at !== publishing,
    read: async () => {
      const res = await at().inject({ url, headers: scope === "operator" ? OPERATOR : {} });
      if (![200, 404].includes(res.statusCode)) throw new Error(`${url}: ${res.body}`);
      return res.statusCode === 200 ? res.body : "";
    },
  }));
}

const box = "bbox=5,51.9,5.3,52.1";
const SPEEDS = `${box}&cellDeg=1&since=2026-01-01T00:00:00Z`;
const everywhere = "bbox=5,48,10,53";
const derivedToo = { also: ["derive"] as const };
/** Routing evidence states every grant it rests on, and is not given where one of them is denied. */
const routing = { also: ["derive", "redistribute", "retain"] as const };
const keptToo = { also: ["retain"] as const };
const emitter = { scopes: ["public"] as const };
const OFFER = "oc:offer:nl-ndw-truck-parking:NL-12_421:1";
const PRICES = `subject=${enc(STATION)}&component=e5&property=fuel.price`;
const COPY: readonly Use[] = ["display", "redistribute", "retain"];
/** Worked out here, whoever reads it after. */
const MADE: readonly Use[] = ["display", "derive"];

const EXITS: readonly Exit[] = [
  ...route("/situations", `/situations?source=${EVENTS}`, RECORD),
  ...route("/situations", `/situations?source=${FLOW}`, QUEUE, derivedToo),
  ...route("/situations/:id", `/situations/${enc(RECORD)}`, RECORD),
  ...route("/situations/:id", `/situations/${enc(QUEUE)}`, QUEUE, derivedToo),
  ...route("/situations.geojson", "/situations.geojson", RECORD, emitter),
  ...route("/situations.jsonld", "/situations.jsonld", RECORD, emitter),
  ...route("/cifs.xml", "/cifs.xml", `${EVENTS}:s1`, emitter),
  ...route("/cifs.json", "/cifs.json", `${EVENTS}:s1`, emitter),
  ...route("/datex2/situations.xml", "/datex2/situations.xml", EVENTS, emitter),
  ...route("/traff.xml", "/traff.xml", "<message ", emitter),
  ...route("/traff/comaps.xml", "/traff/comaps.xml?bbox=51,6,52,7", "<message ", emitter),
  ...route("/history/:class/:id", `/history/situation/${enc(RECORD)}`, RECORD, keptToo),
  ...route("/features", "/features?limit=200", TWIN),
  ...route("/features", "/features?limit=200&canonical=1", STATION),
  ...route("/features.geojson", "/features.geojson?limit=200", TWIN, emitter),
  ...route("/features.jsonld", "/features.jsonld?limit=200", TWIN, emitter),
  ...route("/features/:id", `/features/${enc(TWIN)}`, TWIN),
  ...route("/features/:id", `/features/${enc(TWIN)}?expand=latest`, '"fuel.price"'),
  ...route("/offers", "/offers?limit=200", OFFER),
  ...route("/offers/:id", `/offers/${enc(OFFER)}`, OFFER),
  ...route("/observations/latest", "/observations/latest?limit=200", TWIN),
  ...route(
    "/observations/latest",
    "/observations/latest?canonical=1&limit=200",
    '"@fused',
    derivedToo,
  ),
  ...route(
    "/observations/grid",
    `/observations/grid?property=parking.available&${everywhere}&cellDeg=5&since=2026-09-01T00:00:00Z`,
    "de-bw-mobidata-parking",
    derivedToo,
  ),
  ...route(
    "/observations",
    `/observations?${PRICES}&from=2026-09-01T00:00:00Z&to=${NOW}`,
    '"amount"',
    keptToo,
  ),
  ...route("/coverage", "/coverage", EVENTS),
  ...route("/situations", `/situations?source=${EVENTS}`, '"originChain"', { at: () => readerApp }),
  ...route("/situations/:id", `/situations/${enc(RECORD)}`, '"originChain"', {
    at: () => readerApp,
  }),
  ...route("/situations.geojson", "/situations.geojson", RECORD, {
    ...emitter,
    at: () => readerApp,
  }),
  ...route("/coverage", "/coverage", EVENTS, { at: () => readerApp }),
  ...route("/features", "/features", SITE, { at: () => readerApp }),
  ...route("/features", "/features?canonical=1", SITE, { at: () => readerApp }),
  ...route("/features/:id", `/features/${enc(SITE)}`, SITE, { at: () => readerApp }),
  ...route("/features", "/features?expand=latest", '"traffic.speed"', { at: () => readerApp }),
  ...route("/offers", "/offers", OFFER, { at: () => readerApp }),
  ...route("/offers/:id", `/offers/${enc(OFFER)}`, OFFER, { at: () => readerApp }),
  ...route("/observations/latest", "/observations/latest", SITE, { at: () => readerApp }),
  ...route("/observations/grid", `/observations/grid?property=traffic.speed&${SPEEDS}`, FLOW, {
    ...derivedToo,
    at: () => readerApp,
  }),
  ...route("/segments/conditions.json", `/segments/conditions.json?${everywhere}`, RECORD, routing),
  ...route("/valhalla/exclusions.json", `/valhalla/exclusions.json?${everywhere}`, RECORD, routing),
  ...route("/segments.geojson", `/segments.geojson?${box}`, FLOW, derivedToo),
  ...route("/segments/speed.csv", "/segments/speed.csv", "\n1,f,", derivedToo),
  ...route("/segments/speed.csv", "/segments/speed.csv", "\n2,f,", derivedToo),
  ...route("/segments/speed-ways.csv", "/segments/speed-ways.csv", "\n1", derivedToo),
  ...route("/segments/profiles.json", "/segments/profiles.json", FLOW, derivedToo),
  {
    name: "POST /traff.xml",
    uses: PUBLIC,
    shows: "<message ",
    read: async () =>
      (
        await app.inject({
          method: "POST",
          url: "/traff.xml",
          headers: { "content-type": "application/xml" },
          payload:
            '<request operation="SUBSCRIBE"><filter_list><filter bbox="51 6 52 7"/></filter_list></request>',
        })
      ).body,
  },
  { name: "GET /stream", uses: PUBLIC, shows: RECORD, read: streamed },
  { name: "the traffic tile", uses: [...PUBLIC, "derive"], shows: FLOW, read: tile },
  {
    name: "the outbox",
    uses: COPY,
    shows: RECORD,
    read: async () => JSON.stringify(updates((await outbox()).orderedItems)),
  },
  {
    name: "the outbox, of a derived record",
    uses: [...COPY, "derive"],
    shows: QUEUE,
    read: async () => JSON.stringify(updates((await outbox()).orderedItems)),
  },
  { name: "a peer's pull", uses: COPY, shows: RECORD, read: () => pulled(EVENTS) },
  {
    name: "a peer's pull, of a derived record",
    uses: [...COPY, "derive"],
    shows: QUEUE,
    read: () => pulled(FLOW),
  },
  // Before tonight's is built, which frees the kept files too and is done with it then.
  { name: "the archive of an earlier night", uses: COPY, shows: RECORD, read: kept },
  {
    name: "the archive of an earlier night, of a derived record",
    uses: [...COPY, "derive"],
    shows: QUEUE,
    read: kept,
  },
  { name: "the archive", uses: COPY, shows: RECORD, read: archived },
  {
    name: "the archive, of a derived record",
    uses: [...COPY, "derive"],
    shows: QUEUE,
    read: archived,
  },
  {
    name: "a free-flow speed read back into a public reading",
    uses: [...PUBLIC, "derive"],
    shows: siteKey(FLOW, "a"),
    read: async () => JSON.stringify([...(await loadBaselineMap(sql, FLOW)).keys()]),
  },
];

/** What the next run of each job makes of a source, which a check on reading alone would not stop. */
const MAKERS: readonly Exit[] = [
  {
    name: "fused readings",
    shows: "es-fuel-test",
    read: () =>
      stored(sql`SELECT fused_sources FROM conditions.observation_latest
                  WHERE source_id IN ('@fused', '@fused-public')`),
  },
  {
    name: "speeds by source",
    shows: FLOW,
    read: () => stored(sql`SELECT source FROM conditions.segment_observation`),
  },
  {
    name: "speeds by segment",
    shows: FLOW,
    read: () => stored(sql`SELECT contributing FROM conditions.segment_speed`),
  },
  {
    name: "speeds from travel times",
    shows: TIMES,
    read: () => stored(sql`SELECT contributing FROM conditions.travel_time_speed`),
  },
  {
    name: "weekly profiles",
    shows: FLOW,
    read: () => stored(sql`SELECT contributing FROM conditions.segment_profile`),
  },
  {
    name: "free-flow speeds",
    shows: FLOW,
    read: () => stored(sql`SELECT source FROM conditions.sensor_baseline`),
  },
].map((maker) => ({ ...maker, uses: MADE }));

/** Routes that hand out nothing of a source's data, and why. */
const WITHOUT_DATA: Readonly<Record<string, string>> = {
  "/taxonomy": "the model's own vocabulary",
  "/schemas/*": "the model's own schemas",
  "/openapi.json": "the description of the API",
  "/sources": "the credit and the rights themselves",
  "/feeds/status": "how polling goes",
};

/** Puts the same permissions in force for every source, here and at the reader. */
async function permitAll(permissions: StoredPermissions, databases = [sql, reader.sql]) {
  for (const db of databases) {
    for (const { id } of await db<{ id: string }[]>`SELECT id FROM conditions.source`) {
      await setPermissions(db, id, permissions);
    }
    // Kept files are freed of what was decided, each time anew.
    await db`UPDATE conditions.source
                SET effective_reason = 'operator', effective_since = clock_timestamp()`;
  }
}

beforeAll(async () => {
  vi.stubEnv("TRAVEL_TIME_ROUTING", "true");
  vi.stubEnv(
    "SEGMENT_REGIONS",
    JSON.stringify([{ id: "nl", bbox: [3, 50, 8, 54], tz: "Europe/Amsterdam" }]),
  );
  nights = await mkdtemp(join(tmpdir(), "oc-exits-nights-"));
  [ours, reader] = await Promise.all([createTestDatabase(), createTestDatabase()]);
  sql = ours.sql;
  await writeFacilities(sql);
  await syncEventPublication(sql, ["situation"]);
  await syncSources(sql, [source(EVENTS, "events"), source(FLOW, "flow")]);
  await seedTravelTimeSource(sql, TIMES);
  await seedRoads();
  await writeSituations(sql, EVENTS, [closure("s1", EVENTS)]);
  await sql`INSERT INTO conditions.source_status
      (source,last_success_at,last_network_success_at,freshness_deadline,updated_at,
       accepted_finished_at,accepted_cadence_sec,accepted_slowest_cadence_sec,accepted_freshness_window_sec)
    SELECT id, ${live}, ${live}, now() + interval '1 day', ${live}, ${live}, 60, 60, 86400
      FROM conditions.source WHERE id IN (${EVENTS}, ${FLOW}, ${TIMES}, ${OFFERS})
    ON CONFLICT (source) DO UPDATE SET accepted_finished_at = excluded.accepted_finished_at,
      accepted_freshness_window_sec = excluded.accepted_freshness_window_sec`;
  await bindSituation(sql, RECORD, {
    status: "exact",
    confidence: 0.9,
    spans: [{ segmentId: "1:f", wayId: 1, start: 0, end: 1 }],
    generation: GENERATION,
    resolverVersion: RESOLVER_VERSION,
  });
  // With no catalogue feed, routing reads the grant the record was stamped with.
  await sql`UPDATE conditions.situation
    SET record = jsonb_set(record, '{provenance,attribution,rights}', ${sql.json(GRANTED)})
    WHERE id = ${RECORD}`;
  await seedSpeeds();
  // What its publisher states of deriving goes with every record of it.
  await sql`UPDATE conditions.observation_latest
    SET template = jsonb_set(template, '{provenance,attribution,rights}', ${sql.json(GRANTED)})
    WHERE source_id = ${FLOW}`;
  // After the readings, whose complete poll holds no congestion.
  await writeSituations(sql, FLOW, [queue()]);
  const site = { type: "Point" as const, coordinates: [5.1, 52] as [number, number] };
  await writeSiteFeature(sql, FLOW, "a", site, [{ ref: "A1" }], live);
  await syncSources(reader.sql, CATALOGUE);
  await permitAll({});
  for (const { source: sourceId } of SHARED) {
    await switchAuthority(reader.sql, {
      sourceId,
      aliases: [],
      origin: PEER,
      by: "test",
      now: live,
    });
  }
  await shareWithReader();

  const serve = (db: postgres.Sql, now: string) => {
    const served = Fastify({ forceCloseConnections: true });
    served.addHook("onRoute", ({ url }) => void routes.add(url));
    registerScope(served, TOKEN);
    registerApiRoutes(served, db, {
      registry: facilitiesRegistry,
      now: () => new Date(now),
      streamPollMs: 50,
    });
    registerPublishRoutes(served, db, new FeedStatusStore(), REPO_CATALOG);
    return served;
  };
  app = serve(sql, NOW);
  readerApp = serve(reader.sql, live);
  await app.listen({ port: 0, host: "127.0.0.1" });
  await readerApp.ready();
}, 120_000);

afterAll(async () => {
  vi.unstubAllEnvs();
  await app?.close();
  await readerApp?.close();
  await Promise.all([ours?.close(), reader?.close()]);
  await rm(nights, { recursive: true, force: true });
}, 30_000);

/** Which of `exits` show what they hold of a source. */
async function showing(exits: readonly Exit[]): Promise<string[]> {
  const shown: string[] = [];
  for (const exit of exits) if ((await exit.read()).includes(exit.shows)) shown.push(exit.name);
  return shown;
}
const named = (exits: readonly Exit[]) => exits.map((exit) => exit.name);

it("holds every route the service answers", () => {
  const answered = new Set([...ANSWERED, "/stream"]);
  expect([...routes].filter((url) => !answered.has(url) && !(url in WITHOUT_DATA))).toEqual([]);
  expect([...answered, ...Object.keys(WITHOUT_DATA)].filter((url) => !routes.has(url))).toEqual([]);
});

it("holds every use and every exit the rules know", () => {
  const ruled = Object.values(SOURCE_EXITS).flatMap((rule) => [
    ...rule.denied,
    ...("granted" in rule ? rule.granted : []),
  ]);
  expect([...new Set(ruled)].sort()).toEqual([...USES].sort());
});

describe("what leaves while every use is granted", () => {
  it("is shown by every exit", async () => {
    await permitAll({});
    await derive();
    expect(await showing(MAKERS)).toEqual(named(MAKERS));
    expect(await showing(EXITS)).toEqual(named(EXITS));
  }, 60_000);
});

it("hands what came from a peer on to nobody, whatever is granted", async () => {
  await permitAll({});
  const sent = (await readWholeOutbox(reader.sql, live)).orderedItems;
  expect(JSON.stringify(sent)).not.toContain(RECORD);
  expect(await archived(reader.sql)).not.toContain(RECORD);
}, 60_000);

describe("what came from a peer under a grant", () => {
  const received = EXITS.filter((exit) => exit.received);
  const uses = (granted: readonly string[]) => reader.sql`
    UPDATE conditions.peer_grant SET terms = jsonb_set(terms, '{uses}', ${reader.sql.json(granted)})`;

  it("is shown by the exits of its use alone", async () => {
    await permitAll({});
    for (const granted of ["alerts", "routing"] as const) {
      await uses([granted]);
      expect(await showing(received), granted).toEqual([]);
      // An application of the operator's that does just that reads it by naming the use.
      const named = await reader.sql`
        SELECT 1 FROM conditions.peer_situations(${live}, ${granted}) WHERE id = ${RECORD}`;
      expect(named, granted).toHaveLength(1);
    }
    await uses(["display"]);
    expect(await showing(received)).toEqual(received.map((exit) => exit.name));
    expect(Object.values(SOURCE_EXITS).map((rule) => "received" in rule && rule.received)).toEqual(
      // Read, shared, copied, worked into products, shared so, kept.
      ["display", "display", false, "display", "display", false],
    );
  }, 60_000);

  it("is counted with its credit, and only where it says itself that it may be worked into products", async () => {
    await permitAll({});
    const grid = async () => {
      const url = `/observations/grid?property=traffic.speed&${SPEEDS}`;
      return (await readerApp.inject({ url })).json() as Grid;
    };
    const [cell] = (await grid()).cell_contributors;
    expect(cell).toMatchObject({ native_sources: [FLOW], lineage_complete: true });
    expect(cell?.contributors).toEqual([expect.objectContaining({ sourceId: FLOW })]);
    // Nothing here knows the source: its own word is all there is.
    await reader.sql`DELETE FROM conditions.source WHERE id = ${FLOW}`;
    const states = (stated: string) => reader.sql`
      UPDATE conditions.peer_series SET template = jsonb_set(template,
        '{provenance,attribution,rights,derived_redistribution}', to_jsonb(${stated}::text))`;
    for (const stated of ["unknown", "no"]) {
      await states(stated);
      expect((await grid()).cells, stated).toEqual([]);
    }
    await states("yes");
    expect((await grid()).cells).toHaveLength(1);
    await syncSources(reader.sql, CATALOGUE);
  }, 60_000);
});

describe.each(USES)("with %s denied", (use) => {
  it("every exit that exercises it shows nothing at once, and every other still does", async () => {
    await permitAll({});
    await derive();
    // A changed reader policy retires its grants. Receive a fresh baseline while the publisher still allows it.
    await permitAll({ [use]: "no" }, [reader.sql]);
    await shareWithReader();
    await permitAll({ [use]: "no" }, [sql]);
    expect(await showing(EXITS)).toEqual(named(EXITS.filter((e) => !e.uses.includes(use))));
  }, 60_000);

  it("the jobs make nothing of the source that the use covers, and do again once it is granted", async () => {
    await permitAll({ [use]: "no" });
    await derive();
    expect(await showing(MAKERS)).toEqual(named(MAKERS.filter((e) => !e.uses.includes(use))));
    await permitAll({});
    await derive();
    expect(await showing(MAKERS)).toEqual(named(MAKERS));
  }, 60_000);
});
