import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { CatalogFeed, FeedEndpoint, LookupFn } from "@openconditions/ingest-framework";
import { createTestDatabase, type TestDatabase } from "@openconditions/test-database";
import { afterAll, beforeAll, expect, it } from "vitest";
import { runSource } from "./helpers/authority.js";
import { repoFeed } from "./helpers/catalog.js";
import { testImporters } from "./helpers/importers.js";

/**
 * What an answer that cannot be read does to what a source published before:
 * nothing, for as long as it lasts, while a list that is empty ends it once it
 * is confirmed.
 */

const PACKAGES = join(import.meta.dirname, "../../../../packages");
const fixture = (path: string) =>
  readFileSync(join(PACKAGES, path.replace("/", "/src/__tests__/fixtures/")), "utf8");
const lookup: LookupFn = async () => [{ address: "93.184.216.34", family: 4 }];
const SIGN_IN = "<!DOCTYPE html><html><body>Please sign in</body></html>";

const importers = testImporters();
let db: TestDatabase;
beforeAll(async () => {
  db = await createTestDatabase();
});
afterAll(async () => {
  await importers.close();
  await db?.close();
});

/** A source polled by the minute, each of its addresses answering with the body named for it. */
function source(feed: CatalogFeed, table: "situation" | "feature") {
  const start = Date.now();
  return {
    poll: (minute: number, bodyOf: (url: string) => string) =>
      runSource(feed, {
        sql: db.sql,
        importers,
        lookup,
        now: () => new Date(start + minute * 60_000).toISOString(),
        fetch: (async (url: string | URL | Request) =>
          new Response(bodyOf(String(url)))) as typeof fetch,
      }),
    live: async () =>
      (
        await db.sql<{ id: string }[]>`
          SELECT id FROM conditions.${db.sql(table)}
           WHERE source_id = ${feed.id} AND tombstoned_at IS NULL ORDER BY id`
      ).map(({ id }) => id),
  };
}

const withMain = (feed: CatalogFeed, main: FeedEndpoint): CatalogFeed => ({
  ...feed,
  endpoints: { main },
  cadenceSec: main.cadenceSec,
});

it("keeps the closures of a source that answers with a page, however long it does", async () => {
  const { poll, live } = source(repoFeed("nz-nzta-events"), "situation");
  expect((await poll(0, () => fixture("roads/nzta-nz/road-events.geojson"))).error).toBeUndefined();
  const before = await live();
  expect(before).toHaveLength(6);

  const broken = [SIGN_IN, "", "{}", '{"type":"FeatureCollection","features":[{"type":"Fea'];
  for (const [i, body] of [...broken, ...broken].entries()) {
    const { error } = await poll(5 + i * 5, () => body);
    expect(error, body).toBeDefined();
    expect(error, body).not.toMatch(/shrank/);
    expect(await live(), body).toEqual(before);
  }

  const nothing = '{"type":"FeatureCollection","features":[]}';
  for (const minute of [50, 55]) await poll(minute, () => nothing);
  expect((await poll(65, () => nothing)).error).toBeUndefined();
  expect(await live()).toEqual([]);
}, 60_000);

it("ends nothing of a road whose file is cut, nor of the one beside it", async () => {
  const road = (...ids: string[]) =>
    JSON.stringify({
      closure: ids.map((identifier) => ({
        identifier,
        title: `A5 | ${identifier}`,
        isBlocked: "true",
        display_type: "CLOSURE",
        coordinate: { lat: 50.1, long: 8.6 + identifier.length / 100 },
        description: ["Vollsperrung", identifier],
      })),
    });
  const urls: [string, string] = ["https://roads.test/A5", "https://roads.test/A7"];
  const main: FeedEndpoint = { urls, fanout: "tolerant", cadenceSec: 300 };
  const { catalog: _, ...feed } = repoFeed("de-autobahn-events") as CatalogFeed & {
    catalog?: unknown;
  };
  const { poll, live } = source(withMain(feed, main), "situation");
  const answers = (second: string) => (url: string) =>
    url.endsWith("A5") ? road("a", "bbb") : second;

  expect((await poll(0, answers(road("ccccc", "ddddddd")))).error).toBeUndefined();
  const before = await live();
  expect(before).toHaveLength(4);
  const cut = road("ccccc", "ddddddd").slice(0, -120);
  for (const [i, second] of [cut, '{"error":"busy"}', SIGN_IN, cut].entries()) {
    expect((await poll(5 + i * 5, answers(second))).error, second).toBeDefined();
    expect(await live(), second).toEqual(before);
  }
  await poll(30, answers(road("ccccc")));
  expect(await live()).toHaveLength(3);
}, 60_000);

it("holds back a table that may have been cut at the end of a row until polls confirm it", async () => {
  const feed = withMain(repoFeed("de-bnetza-charging"), {
    url: "https://register.test/list.csv",
    cadenceSec: 300,
  });
  const { poll, live } = source(feed, "feature");
  const table = fixture("charging/bnetza.csv");
  expect((await poll(0, () => table)).error).toBeUndefined();
  const before = await live();
  const lines = table.split(/(?<=\n)/);
  const half = lines.slice(0, lines.length - Math.ceil(before.length * 0.75)).join("");
  for (const minute of [5, 10]) {
    expect((await poll(minute, () => half)).error).toMatch(/shrank/);
    expect(await live()).toEqual(before);
  }
  expect((await poll(20, () => half)).error).toBeUndefined();
  expect((await live()).length).toBeLessThan(before.length / 2 + 1);
}, 60_000);

// Two layers, one series of ids: an event in both is one record, as the later layer has it.
it("shows an event of two layers once, and ends nothing while one layer fails", async () => {
  const feed = { ...repoFeed("nz-nzta-events"), id: "nz-nzta-layers-events" };
  const { poll, live } = source(feed, "situation");
  const points = JSON.parse(fixture("roads/nzta-nz/highway-information.geojson"));
  const stretches = JSON.parse(fixture("roads/nzta-nz/highway-information-areas.geojson"));
  const bridge = points.features.find(
    ({ properties }: { properties: { eventId: number } }) => properties.eventId === 547334,
  );
  const both = {
    ...stretches,
    features: [
      ...stretches.features,
      { ...bridge, geometry: stretches.features[0].geometry as object },
    ],
  };
  const answer =
    (first: object | string, second: object | string) =>
    (url: string): string => {
      const body = url.includes("/FeatureServer/1/") ? second : first;
      return typeof body === "string" ? body : JSON.stringify(body);
    };
  const shape = async () =>
    (
      await db.sql<{ id: string; shape: string }[]>`
        SELECT id, GeometryType(geom) AS shape FROM conditions.situation
         WHERE source_id = ${feed.id} AND tombstoned_at IS NULL AND id LIKE ${"%:547334"}`
    ).map((row) => row.shape);

  expect((await poll(0, answer(points, stretches))).error).toBeUndefined();
  const all = await live();
  expect(all).toHaveLength(12);
  expect(await shape()).toEqual(["POINT"]);

  // NZTA now draws the bridge as a stretch too, and for one poll lists it in both layers.
  expect((await poll(5, answer(points, both))).error).toBeUndefined();
  expect(await live()).toEqual(all);
  expect(await shape()).toEqual(["MULTILINESTRING"]);
  const moved = { ...points, features: points.features.filter((f: unknown) => f !== bridge) };
  expect((await poll(10, answer(moved, both))).error).toBeUndefined();
  expect(await live()).toEqual(all);
  expect(await shape()).toEqual(["MULTILINESTRING"]);

  for (const [i, bodies] of [answer(moved, SIGN_IN), answer("{}", both)].entries()) {
    expect((await poll(15 + 5 * i, bodies)).error).toBeDefined();
    expect(await live()).toEqual(all);
  }
});
