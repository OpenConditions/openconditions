import {
  type CatalogFile,
  type FeedDefinition,
  feedBaseShape,
  lintCatalog,
  regionFileSchema,
} from "@openconditions/ingest-framework";
import { expect, test } from "vitest";
import { CHARGING_PRODUCTS, chargingDomain } from "../descriptor.js";
import { chargingFeedShape, chargingMappingSchema } from "../feed-schema.js";
import { chargingCatalogue } from "./helpers/charging-feed.js";
import { chargingReaders } from "./helpers/readers.js";

const NOW = new Date("2026-10-06T12:00:00Z");

const ROW = { row: { standard: { field: "plug" } } };

const feed = (over: Record<string, unknown> = {}): FeedDefinition =>
  ({
    subdivision: "vlg",
    operator: "mow",
    product: "charging",
    name: "Flemish charge points",
    tier: "authoritative",
    format: "geojson",
    endpoints: { main: { url: "https://example.org/laadpunten.json", cadenceSec: 86400 } },
    freshnessWindowSec: 172800,
    license: "CC-BY-4.0",
    attribution: "Departement MOW",
    privacyUrl: "https://example.org/privacy",
    layout: {},
    charging: { id: "id", connectors: ROW },
    ...over,
  }) as FeedDefinition;

const file = (feeds: FeedDefinition[]): CatalogFile => ({
  path: "feeds/charging/be.jsonc",
  domain: "charging",
  region: "be",
  maintainers: [],
  $schema: "../schema/charging.schema.json",
  feeds,
});

const lint = (f: FeedDefinition) =>
  lintCatalog([file([f])], { groups: {} }, [chargingDomain], NOW).map((i) => i.message);

test("chargingDomain registers its formats with their roles and what they produce", () => {
  expect(chargingDomain.id).toBe("charging");
  expect(chargingDomain.products).toEqual(["charging"]);
  expect(CHARGING_PRODUCTS).toEqual(["charging"]);
  expect(chargingDomain.feedShape).toBe(chargingFeedShape);
  const main = { main: { required: true } };
  const changes = { required: false, status: true };
  const live = { ...changes, states: "whole" };
  expect(
    Object.fromEntries(Object.entries(chargingDomain.slots).map(([id, f]) => [id, f.roles])),
  ).toEqual({
    geojson: main,
    json: main,
    csv: main,
    ocpi: {
      main: { required: true },
      status: live,
      changes: { ...changes, accumulatesSince: "status" },
      tariffs: { required: false, offers: true },
      associations: { required: false, offers: true },
      sources: { required: false },
    },
    oicp: { main: { required: true }, status: live },
    datex2: { main: { required: true }, status: live },
    digitraffic: {
      main: { required: true },
      status: live,
      tariffs: { required: false, offers: true },
    },
    overpass: main,
    bnetza: main,
    irve: { main: { required: true }, status: live, tariffs: { required: false, offers: true } },
    afdc: { ...main, networks: { required: false, beside: true } },
    nobil: main,
    eipa: {
      pools: { required: true },
      stations: { required: true },
      points: { required: true },
      operators: { required: false, beside: true },
      dictionary: { required: false, beside: true },
      status: { ...live, offers: true },
    },
    "circuit-electrique": main,
    dimenc: { main: { required: true }, points: { required: true } },
    cynap: main,
    chargy: main,
    evroam: main,
    geofa: main,
    keco: {
      main: { required: true },
      status: { ...changes, accumulatesSince: "main", changesWindowSec: 600 },
    },
    lta: main,
    "tii-dxp": {
      main: { required: true },
      status: live,
      tariffs: { required: false, offers: true },
    },
    "ich-tanke-strom": {
      main: { required: true },
      status: live,
      changes: { ...changes, accumulatesSince: "status" },
      tariffs: { required: false, offers: true },
    },
    myfah: { main: { required: true }, status: { ...live, required: true } },
    tdx: {
      sites: { required: true },
      tariffs: { required: false, offers: true },
      status: live,
      connectors: { required: false },
      points: { required: false, beside: true },
      operators: { required: false, beside: true },
      servicetimes: { required: false, beside: true },
    },
    ocm: main,
    pun: main,
  });
  // Every format with a live status role reads it alone too.
  expect(
    Object.entries(chargingDomain.slots)
      .filter(([, f]) => f.modes.includes("status"))
      .map(([id]) => id),
  ).toEqual([
    "ocpi",
    "oicp",
    "datex2",
    "digitraffic",
    "tii-dxp",
    "ich-tanke-strom",
    "myfah",
    "irve",
    "eipa",
    "keco",
    "tdx",
  ]);
  for (const [code, format] of Object.entries(chargingDomain.slots)) {
    expect(format.id).toBe(code);
    expect(format.kind).toBe("features");
    expect(format.products).toEqual(["charging"]);
    expect(format.produces).toEqual(
      code === "pun" || code === "geofa"
        ? { kinds: ["charging_site", "evse", "connector"], properties: [] }
        : {
            kinds: ["charging_site", "evse", "connector", "energy_tariff"],
            properties: ["charging.evse_status", "charging.connector_status"],
          },
    );
  }
});

test("the feed shape is the base shape plus the layout and charging blocks", () => {
  for (const key of Object.keys(feedBaseShape)) expect(chargingFeedShape).toHaveProperty(key);
  const schema = regionFileSchema(chargingFeedShape);
  expect(schema.safeParse({ feeds: [feed()] }).success).toBe(true);
  const charging = (mapping: Record<string, unknown>) =>
    schema.safeParse({ feeds: [feed({ charging: { id: "id", ...mapping } })] }).success;
  // Strict, with the closed vocabularies in its maps.
  expect(charging({ connectors: ROW, colour: "red" })).toBe(false);
  expect(
    charging({ connectors: { row: { standard: { field: "plug", map: { T2: "TYPE_TWO" } } } } }),
  ).toBe(false);
  expect(charging({ connectors: ROW, audience: { field: "a", map: { x: "everyone" } } })).toBe(
    false,
  );
  // Exactly one way to read connectors.
  expect(charging({})).toBe(false);
  expect(
    charging({
      connectors: { ...ROW, columns: [{ count: "n", standard: "IEC_62196_T2" }] },
    }),
  ).toBe(false);
  expect(
    charging({
      connectors: { list: { field: "plugs", separator: ",", pattern: "(?<type>.+" } },
    }),
  ).toBe(false);
  expect(
    charging({
      connectors: { columns: [{ count: "n", standard: "IEC_62196_T2", powerKw: -1 }] },
    }),
  ).toBe(false);
  // Charger groups only carry a list of connectors, and a plug count is never a charger count.
  const groups = { field: "chargers", separator: ",", pattern: "(?<power>.+)" };
  const plugs = { field: "plugs", separator: ",", pattern: "(?<type>.+)" };
  expect(charging({ connectors: { list: { ...plugs, as: "connectors", groups } } })).toBe(true);
  expect(charging({ connectors: { list: { ...plugs, groups } } })).toBe(false);
  expect(charging({ connectors: { list: { ...plugs, count: "n" } } })).toBe(false);
});

test("every catalogue feed in a layout passes the mapping schema", () => {
  const layouts = [...chargingCatalogue().values()].filter((f) =>
    ["geojson", "json", "csv"].includes(f.format),
  );
  expect(layouts.length).toBeGreaterThanOrEqual(5);
  for (const f of layouts) expect(chargingMappingSchema.safeParse(f.charging).success).toBe(true);
});

test("a layout feed with its charging mapping and layout block is clean", () => {
  expect(lint(feed())).toEqual([]);
});

test("a layout feed without a charging mapping is a lint issue", () => {
  expect(lint(feed({ charging: undefined }))).toEqual([
    expect.stringMatching(/format geojson needs a charging mapping/),
  ]);
  expect(lint(feed({ layout: undefined }))).toEqual([
    expect.stringMatching(/format geojson needs a layout block/),
  ]);
});

test("a format without a payload parses to nothing", () => {
  const ctx = { fetchedAt: "2026-10-06T06:00:00Z", cadenceSec: 300, reference: {} };
  for (const [id, format] of Object.entries(chargingReaders)) {
    if (id === "pun") {
      expect(() => format.parse({} as never, {}, ctx)).toThrow("complete acquired generation");
      continue;
    }
    const out = format.parse({} as never, {}, ctx);
    expect(out.features).toEqual([]);
    expect(out.observations).toEqual([]);
    expect(out.offers).toEqual([]);
  }
});
