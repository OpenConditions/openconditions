import {
  feedBaseShape,
  lintCatalog,
  readCatalogDir,
  regionFileJsonSchema,
  regionFileSchema,
} from "@openconditions/ingest-framework";
import { expect, test } from "vitest";
import { VEHICLES_PRODUCTS, vehiclesDomain } from "../descriptor.js";
import { vehiclesFeedShape } from "../feed-schema.js";
import { vehiclesReaders } from "./helpers/readers.js";
import { FEEDS_DIR, vehiclesCatalogue } from "./helpers/vehicles-feed.js";

const NOW = new Date("2026-11-08T00:00:00Z");

test("vehiclesDomain registers the Digitraffic maintenance tracking, which may answer with no vehicle", () => {
  expect(vehiclesDomain.id).toBe("vehicles");
  expect(vehiclesDomain.products).toEqual(["maintenance"]);
  expect(VEHICLES_PRODUCTS).toEqual(["maintenance"]);
  expect(vehiclesDomain.feedShape).toBe(vehiclesFeedShape);
  expect(Object.keys(vehiclesDomain.slots)).toEqual(["iowa-avl", "digitraffic"]);
  expect(vehiclesDomain.slots["digitraffic"]).toMatchObject({
    id: "digitraffic",
    kind: "measurements",
    products: ["maintenance"],
    completeness: { empty: "answer" },
    transient: "restated",
    roles: { main: { required: true } },
  });
});

test("the feed shape is the base shape alone, and strict", () => {
  expect(Object.keys(vehiclesFeedShape).sort()).toEqual(Object.keys(feedBaseShape).sort());
  const { file } = vehiclesCatalogue().get("fi-digitraffic-maintenance")!;
  const [definition] = readCatalogDir(FEEDS_DIR, [vehiclesDomain], {
    otherDomains: "ignore",
  }).files.find((f) => f.path === file)!.feeds;
  const accepts = (feed: unknown) =>
    regionFileSchema(vehiclesFeedShape).safeParse({ feeds: [feed] }).success;
  expect(accepts(definition)).toBe(true);
  expect(accepts({ ...definition, layout: { lon: "x", lat: "y" } })).toBe(false);
});

test("the catalogue's vehicles feeds lint clean", () => {
  const catalog = readCatalogDir(FEEDS_DIR, [vehiclesDomain], { otherDomains: "ignore" });
  expect(catalog.files.map((f) => f.region)).toEqual(["fi", "us"]);
  expect([...vehiclesCatalogue().keys()]).toEqual([
    "fi-digitraffic-maintenance",
    "us-ia-iowadot-maintenance",
  ]);
  expect(lintCatalog(catalog.files, { groups: {} }, [vehiclesDomain], NOW)).toEqual([]);
});

test("the domain renders its catalogue JSON Schema", () => {
  const schema = JSON.stringify(regionFileJsonSchema(vehiclesDomain));
  expect(schema).toContain("extrasAllow");
});

test("a format without a payload parses to nothing", () => {
  const ctx = { fetchedAt: "2026-10-14T23:24:56Z", cadenceSec: 60, reference: {} };
  for (const format of Object.values(vehiclesReaders)) {
    const out = format.parse({} as never, {}, ctx);
    expect(out.features).toEqual([]);
    expect(out.observations).toEqual([]);
    expect(out.offers).toEqual([]);
  }
});
