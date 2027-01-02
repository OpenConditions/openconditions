import type { Catalog } from "@openconditions/ingest-framework";
import { RESOLVER_VERSION } from "@openconditions/road-network";
import { createTestDatabase, type TestDatabase } from "@openconditions/test-database";
import Fastify, { type FastifyInstance } from "fastify";
import { afterAll, beforeAll, expect, it } from "vitest";
import { ROUTE_BOUNDS } from "../api/bounds.js";
import { openApiDocument } from "../api/openapi.js";
import { registerApiRoutes } from "../api/routes.js";
import { registerScope } from "../api/scope.js";
import { FeedStatusStore } from "../feed-status.js";
import { registerPublishRoutes } from "../publish-routes.js";
import { registerStatusRoute } from "../status-route.js";
import { REPO_CATALOG, testFeed } from "./helpers/catalog.js";
import { facilitiesRegistry, NOW, STATION, writeFacilities } from "./helpers/facilities.js";
import { bindSituation, situationDraft, writeSituations } from "./helpers/situations.js";
import { stubAuthority } from "./helpers/stub-authority.js";

/**
 * What a cache can do with each public answer. An `ETag` is a promise: who sends
 * it back while nothing changed is not sent the same again. So an answer either
 * keeps that promise, whenever it is asked, or has no tag.
 */
const SOURCE = "revalidation-test";
const CLOSURE = `oc:situation:${SOURCE}:a1`;
const GENERATION = "graph-revalidation-test";
const BOX = "6.7,51.1,7,51.3";

/** How each public route is asked here. */
const ROUTES: Record<string, string> = {
  "/status": "/status",
  "/openapi.json": "/openapi.json",
  "/taxonomy": "/taxonomy",
  "/schemas/*": "/schemas/index.json",
  "/feeds/status": "/feeds/status",
  "/stream": "/stream",
  "/traff/comaps.xml": `/traff/comaps.xml?bbox=51.1,6.7,51.3,7`,

  "/sources": "/sources",
  "/coverage": "/coverage",
  "/situations": "/situations",
  "/situations.geojson": "/situations.geojson",
  "/situations.jsonld": "/situations.jsonld",
  "/datex2/situations.xml": "/datex2/situations.xml",
  "/situations/:id": `/situations/${encodeURIComponent(CLOSURE)}`,
  "/history/:class/:id": `/history/situation/${encodeURIComponent(CLOSURE)}`,
  "/traff.xml": "/traff.xml",
  "/cifs.xml": "/cifs.xml",
  "/cifs.json": "/cifs.json",
  "/features": "/features?expand=components,latest,offers",
  "/features.geojson": "/features.geojson",
  "/features.jsonld": "/features.jsonld",
  "/features/:id": `/features/${encodeURIComponent(STATION)}`,
  "/offers": "/offers",
  "/offers/:id": "",
  "/observations/latest": "/observations/latest",
  "/observations": `/observations?subject=${encodeURIComponent(STATION)}&component=e5&property=fuel.price&source=es-minetur-fuel`,
  "/observations/grid":
    "/observations/grid?property=fuel.price&bbox=-10,35,15,55&cellDeg=1&since=2020-01-01T00:00:00Z",
  "/valhalla/exclusions.json": `/valhalla/exclusions.json?bbox=${BOX}`,
  "/segments/conditions.json": "/segments/conditions.json?scheduled=1",
  "/segments.geojson": `/segments.geojson?bbox=${BOX}`,
  "/segments/speed.csv": "/segments/speed.csv",
  "/segments/speed-ways.csv": "/segments/speed-ways.csv",
  "/segments/profiles.json": "/segments/profiles.json",
};

let db: TestDatabase;
let app: FastifyInstance;

beforeAll(async () => {
  db = await createTestDatabase();
  const { sql } = db;
  await writeFacilities(sql);
  const [offer] = await sql<{ id: string }[]>`SELECT id FROM conditions.offer LIMIT 1`;
  ROUTES["/offers/:id"] = `/offers/${encodeURIComponent(offer!.id)}`;
  await sql`INSERT INTO conditions.road_graph_state
    (singleton, generation, regions, highway_classes, pbf_provenance, imported_at, activated_at)
    VALUES (true, ${GENERATION}, '[]', '["motorway"]', '[]', now(), now())`;
  await sql`INSERT INTO conditions.source_status
    (source, last_success_at, last_network_success_at, freshness_deadline)
    VALUES (${SOURCE}, now(), now(), now() + interval '1 day')`;
  await sql`INSERT INTO conditions.road_segment
      (segment_id, way_id, dir, geom, highway, ref, length_m, min_zoom, free_flow_kph, computed_at)
    SELECT '10:' || d, 10, d, ST_GeomFromText('LINESTRING(6.8 51.2, 6.9 51.2)', 4326),
           'motorway', 'A57', 7000, 5, 100, now() FROM unnest(ARRAY['f', 'b']) d`;
  // Open ended, so a format that needs an end has to make one up.
  const draft = situationDraft("a1", {}, SOURCE);
  const provenance = draft["provenance"] as Record<string, unknown>;
  await writeSituations(sql, SOURCE, [
    {
      ...draft,
      location: {
        ...(draft["location"] as object),
        direction: { value: "both", basis: "geometry" },
      },
      provenance: { ...provenance, attribution: { provider: SOURCE, license: "CC0-1.0" } },
    },
  ]);
  await bindSituation(sql, CLOSURE, {
    status: "exact",
    confidence: 0.9,
    directionMode: "both",
    generation: GENERATION,
    resolverVersion: RESOLVER_VERSION,
    spans: [
      { segmentId: "10:f", wayId: 10, dir: "f", start: 0, end: 1 },
      { segmentId: "10:b", wayId: 10, dir: "b", start: 0, end: 1 },
    ],
  });
  const catalog: Catalog = {
    ...REPO_CATALOG,
    feeds: [testFeed({ id: SOURCE, license: "CC0-1.0", attribution: SOURCE })],
  };
  app = Fastify();
  registerScope(app, undefined);
  registerStatusRoute(app, {
    authority: stubAuthority(),
    standby: () => false,
    handover: false,
    recovering: () => false,
    halted: () => false,
    restricted: () => 0,
  });
  registerPublishRoutes(app, sql, new FeedStatusStore(), catalog);
  // Five minutes after the facilities were polled, and going on from there.
  const started = Date.now();
  const now = () => new Date(Date.parse(NOW) + 300_000 + Date.now() - started);
  registerApiRoutes(app, sql, {
    registry: facilitiesRegistry,
    catalog,
    now,
    coverageMaxAgeMs: 0,
  });
  await app.ready();
}, 120_000);

afterAll(async () => {
  await app?.close();
  await db?.close();
}, 30_000);

it("names every public route", () => {
  expect(Object.keys(ROUTES).sort()).toEqual(Object.keys(ROUTE_BOUNDS).sort());
});

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
/** Streams answer for as long as they are open. */
const asked = () => Object.entries(ROUTES).filter(([route]) => route !== "/stream");

/** Every answer, and with the tags of `held` what is sent to who holds those. */
async function ask(held?: ReadonlyMap<string, string>) {
  const answers = new Map<string, Awaited<ReturnType<FastifyInstance["inject"]>>>();
  for (const [route, url] of asked()) {
    const tag = held?.get(route);
    answers.set(
      route,
      await app.inject({ url, headers: tag === undefined ? {} : { "if-none-match": tag } }),
    );
  }
  return answers;
}

const tagsOf = (answers: Awaited<ReturnType<typeof ask>>) =>
  new Map(
    [...answers].flatMap(([route, { headers }]) =>
      headers.etag ? [[route, headers.etag] as const] : [],
    ),
  );

it("tags what it can tell to be unchanged later, and nothing else", async () => {
  const first = await ask();
  expect(
    [...first].filter(([, { statusCode }]) => statusCode !== 200).map(([route]) => route),
  ).toEqual([]);
  // They say something, or it is no test that they say the same again.
  for (const route of [
    "/segments/conditions.json",
    "/valhalla/exclusions.json",
    "/traff.xml",
    "/cifs.xml",
    "/datex2/situations.xml",
  ]) {
    expect(first.get(route)?.body, route).toMatch(/a1|lon/);
  }
  const tags = tagsOf(first);
  // As the OpenAPI document says of each.
  const documented = openApiDocument().paths as Record<string, { get: { responses: object } }>;
  const tagged = asked()
    .map(([route]) => route)
    .filter((route) => {
      const path = route.replaceAll("*", "{path}").replace(/:(\w+)/g, "{$1}");
      return "304" in (documented[path]?.get.responses ?? {});
    });
  expect([...tags.keys()].sort()).toEqual(tagged.sort());
  // The clock went on, to another second as well: some formats state no less.
  await wait(1100);
  const later = await ask(tags);
  const resent = [...tags.keys()].filter((route) => later.get(route)?.statusCode !== 304);
  expect(resent).toEqual([]);
}, 60_000);

it("sends an answer again once what it says changed", async () => {
  const tags = tagsOf(await ask());
  await writeSituations(db.sql, SOURCE, [], new Date().toISOString());
  const changed = await ask(tags);
  const says = [
    "/situations",
    "/situations.geojson",
    "/situations.jsonld",
    "/datex2/situations.xml",
    "/traff.xml",
    "/cifs.xml",
    "/cifs.json",
    "/coverage",
    "/segments/conditions.json",
    "/valhalla/exclusions.json",
    "/history/:class/:id",
  ];
  expect(says.filter((route) => changed.get(route)?.statusCode !== 200)).toEqual([]);
}, 60_000);
