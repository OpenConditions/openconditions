import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  materializeCatalogChildren,
  type ParseContext,
  withResolvers,
} from "@openconditions/ingest-framework";
import { describe, expect, test } from "vitest";
import { autobahnIndexResolver, wzdxRegistryResolver } from "../catalog/index.js";
import { ROAD_PRODUCTS, roadsDomain } from "../descriptor.js";
import { parseFintrafficStations } from "../stations-fintraffic.js";
import { roadsReaders } from "./helpers/readers.js";
import { roadFeed } from "./helpers/road-feed.js";
import { parseDatexSiteTable } from "./reference-documents.js";

const fixture = (path: string) => readFileSync(join(import.meta.dirname, "fixtures", path));

const ctx = (reference: Record<string, unknown> = {}): ParseContext => ({
  fetchedAt: "2026-09-18T10:00:00.000Z",
  cadenceSec: 60,
  reference,
});

test("every roads format serves roads products only", () => {
  for (const f of Object.values(roadsDomain.slots)) {
    for (const p of f.products) expect(ROAD_PRODUCTS).toContain(p);
  }
});

test("registers DATEX situations separately from streaming measurements", () => {
  expect(roadsDomain.slots["datex2"]!.kind).toBe("situations");
  expect(roadsDomain.slots["datex2-measured"]!.kind).toBe("measurements");
  expect(roadsDomain.slots["datex2-measured"]!.modes).toContain("stream");
});

test("autobahn children are named by road, service and product", () => {
  expect(autobahnIndexResolver.snapshot[0]!.qualifier).toMatch(/^a\d+-[a-z]+$/);
});

test("the roads module loads no feeds", async () => {
  expect(Object.keys(await import("../index.js"))).not.toContain("FEED_SOURCES");
});

describe("roads formats", () => {
  test("each format is keyed by its own id", () => {
    for (const [code, format] of Object.entries(roadsDomain.slots)) expect(format.id).toBe(code);
  });

  test("situation formats read one required main endpoint into events or conditions", () => {
    const situations = Object.values(roadsDomain.slots).filter((f) => f.kind === "situations");
    expect(situations.map((f) => f.id).sort()).toEqual(
      [
        "autobahn",
        "caltrans-lcs",
        "cars",
        "cifs",
        "datex2",
        "digitraffic",
        "flatjson",
        "gddkia",
        "geojson",
        "ibi511",
        "ibi511-conditions",
        "lta",
        "ohgo-events",
        "open511",
        "sevas",
        "trafikverket",
        "vic-disruptions",
        "wa-webeoc",
        "wzdx",
      ].sort(),
    );
    for (const f of situations) {
      expect(f.products).toEqual(["events", "conditions"]);
      expect(f.roles).toEqual({ main: { required: true } });
    }
  });

  test("measurement formats serve flow or travel times and name only reference decoders for their sites", () => {
    const measurements = Object.values(roadsDomain.slots).filter((f) => f.kind === "measurements");
    expect(measurements).toHaveLength(17);
    for (const f of measurements) {
      // Every flow feed is read as sensors and averaged into segment speeds.
      expect(f.products).toEqual(f.id === "datex2-travel-times" ? ["traveltimes"] : ["flow"]);
      expect(f.roles["main"]).toEqual({ required: true });
    }
  });

  test("a site table is required only where the parser cannot place a reading without it", () => {
    const required = Object.values(roadsDomain.slots)
      .filter((f) => f.roles["sites"]?.required)
      .map((f) => f.id)
      .sort();
    expect(required).toEqual([
      "bcn-trams",
      "datex2-travel-times",
      "fintraffic-tms",
      "hk-td",
      "miv",
      "webtris",
    ]);
    expect(roadsDomain.slots["datex2-measured"]!.roles["sites"]).toEqual({
      required: false,
      decoders: ["datex2-sites", "france-comptage-csv"],
    });
    expect(roadsDomain.slots["datex2-elaborated"]!.roles["sites"]).toEqual({
      required: false,
      decoders: ["datex2-locations"],
    });
  });

  test("every format reads its reference data with a decoder of its own reader", () => {
    for (const [code, format] of Object.entries(roadsDomain.slots)) {
      expect(Object.keys(roadsReaders[code]!.reference).sort(), code).toEqual(
        [...(format.roles["sites"]?.decoders ?? [])].sort(),
      );
    }
  });

  test("the old dual and DATEX flow codes are gone", () => {
    for (const code of ["datex-elaborated", "datex-site-table", "datex-predefined-locations"]) {
      expect(roadsDomain.slots[code]).toBeUndefined();
    }
  });
});

describe("parsing through a format", () => {
  test("a situation format drafts the situations of the main payloads", () => {
    const feed = roadFeed({ id: "nl-ndw-events", region: "nl", format: "datex2" });
    const out = roadsReaders["datex2"]!.parse(
      feed,
      { main: [fixture("ndw/restrictions-v3.xml")] },
      ctx(),
    );
    expect(out.situations.length).toBeGreaterThan(0);
    expect(out.offers).toEqual([]);
    expect(
      out.situations.every((s) => String(s["id"]).startsWith("oc:situation:nl-ndw-events:")),
    ).toBe(true);
  });

  test("a measurement format reads its sites from the decoded reference", () => {
    const feed = roadFeed({
      id: "fi-fintraffic-flow",
      region: "fi",
      product: "flow",
      format: "fintraffic-tms",
    });
    const format = roadsReaders["fintraffic-tms"]!;
    const payloads = { main: [fixture("flow/fintraffic-tms.json")] };
    const sites = parseFintrafficStations(fixture("flow/fintraffic-stations.json"));
    const out = format.parse(feed, payloads, ctx({ sites }));
    expect(out.features.length).toBeGreaterThan(0);
    expect(out.observations.length).toBeGreaterThan(0);
    expect(out.offers).toEqual([]);
    expect(format.parse(feed, payloads, ctx()).observations).toEqual([]);
  });

  test("streaming a DATEX measured-data document drafts what the buffered parse does", () => {
    const feed = roadFeed({
      id: "nl-ndw-flow",
      region: "nl",
      product: "flow",
      format: "datex2-measured",
      laneNumbering: "left_first",
    });
    const doc = fixture("ndw-flow/trafficspeed.xml");
    const sites = parseDatexSiteTable(fixture("ndw-flow/measurement_site_table.xml"));
    const format = roadsReaders["datex2-measured"]!;
    const reader = format.stream!(feed, ctx({ sites }));
    reader.write(doc.subarray(0, 1000));
    reader.write(doc.subarray(1000));
    expect(reader.close()).toEqual(format.parse(feed, { main: [doc] }, ctx({ sites })));
  });

  test("a truncated streamed document throws instead of reading as fewer readings", () => {
    const feed = roadFeed({ region: "nl", product: "flow", format: "datex2-measured" });
    const doc = fixture("ndw-flow/trafficspeed.xml");
    const reader = roadsReaders["datex2-measured"]!.stream!(feed, ctx());
    reader.write(doc.subarray(0, Math.floor(doc.length / 2)));
    reader.write(Buffer.from("<<<"));
    expect(() => reader.close()).toThrow(/truncated/);
  });
});

describe("roads catalogue resolvers", () => {
  const domain = withResolvers(roadsDomain, [autobahnIndexResolver, wzdxRegistryResolver]);

  test("every Autobahn snapshot child resolves under its parent with the parent's licence", () => {
    const parent = roadFeed({
      region: "de",
      operator: "autobahn",
      format: "autobahn",
      license: "LicenseRef-GeoNutzV",
      catalog: { resolver: "autobahn-index", approvedChildren: [] },
    });
    const { discovered, issues } = materializeCatalogChildren([parent], [domain]);
    expect(issues).toEqual([]);
    expect(discovered).toHaveLength(autobahnIndexResolver.snapshot.length);
    expect(discovered.map((c) => c.id)).toContain("de-autobahn-a1-warning-events");
    for (const child of autobahnIndexResolver.snapshot) expect(child.license).toBeUndefined();
    for (const child of discovered) expect(child.license).toBe("LicenseRef-GeoNutzV");
  });

  test("every WZDx snapshot child resolves, unverified ones as NOASSERTION with the registry note", () => {
    const parent = roadFeed({
      region: "us",
      operator: "wzdx",
      format: "wzdx",
      license: "NOASSERTION",
      terms: { note: "WZDx feed registry" },
      catalog: { resolver: "wzdx-registry", approvedChildren: [] },
    });
    const { discovered, issues } = materializeCatalogChildren([parent], [domain]);
    expect(issues).toEqual([]);
    expect(discovered).toHaveLength(wzdxRegistryResolver.snapshot.length);
    for (const child of wzdxRegistryResolver.snapshot) {
      expect(child.qualifier).toMatch(/^[0-9a-f]{16}$/);
      if (child.license === "NOASSERTION") {
        // Listed, not reviewed: no review date stands for a grant nobody read.
        expect(child.terms).toEqual({
          note: "WZDx registry metadata (no dataset grant verified)",
        });
      }
    }
  });
});
