import {
  type FeedDefinition,
  feedBaseShape,
  regionFileJsonSchema,
  regionFileSchema,
} from "@openconditions/ingest-framework";
import { expect, test } from "vitest";
import { HAZARDS_PRODUCTS, hazardsDomain } from "../descriptor.js";
import { hazardsFeedShape } from "../feed-schema.js";
import { dwdFeed, ecccFeed, hazardsCatalogue } from "./helpers/hazards-feed.js";
import { hazardsReaders } from "./helpers/readers.js";

test("hazardsDomain registers the cap format over its alerts, index and areas roles", () => {
  expect(hazardsDomain.id).toBe("hazards");
  expect(hazardsDomain.products).toEqual(["alerts", "fires", "smoke", "quakes", "events"]);
  expect(HAZARDS_PRODUCTS).toEqual(hazardsDomain.products);
  expect(hazardsDomain.feedShape).toBe(hazardsFeedShape);
  const cap = hazardsDomain.slots["cap"]!;
  expect(cap).toMatchObject({ id: "cap", kind: "situations", products: ["alerts"] });
  expect(cap.roles).toEqual({
    alerts: { required: true },
    index: { required: false },
    areas: { required: false, beside: true },
  });
  for (const [code, format] of Object.entries(hazardsDomain.slots)) expect(format.id).toBe(code);
});

test("the formats that keep a state are planned, never archived with uncleared rights, and end nothing an answer leaves out", () => {
  const stateful = Object.values(hazardsDomain.slots).filter((slot) => slot.state);
  expect(stateful.map(({ id }) => id)).toEqual(["jma-xml", "geonet"]);
  for (const slot of stateful) {
    // JMA's records are restated from its state whole, GeoNet's are what changed.
    const absence = slot.id === "geonet" ? "kept" : "ends";
    expect(slot, slot.id).toMatchObject({ completeness: { absence }, modes: ["full"] });
    expect(Object.keys(slot.operations!).length, slot.id).toBeGreaterThan(0);
  }
  expect(hazardsDomain.slots["jma-xml"]).toMatchObject({
    retention: { raw: "never" },
    acquisition: { sharedBudget: true, answerBytes: 8_000_000, totalBytes: 16_000_000 },
    state: { maxBytes: 32_000_000 },
  });
  expect(hazardsDomain.slots["nsw-rfs"]).toMatchObject({
    completeness: { absence: "kept" },
    ordersReports: true,
  });
});

test("the feed shape adds the explicit RFS snapshot qualification control", () => {
  expect(Object.keys(hazardsFeedShape).sort()).toEqual(
    [...Object.keys(feedBaseShape), "rfsCurrentSnapshotQualified"].sort(),
  );
  const feed = {
    operator: "dwd",
    product: "alerts",
    name: "DWD weather warnings",
    tier: "authoritative",
    format: "cap",
    endpoints: { alerts: { url: "https://opendata.dwd.de/a.zip", cadenceSec: 300 } },
    freshnessWindowSec: 1800,
    license: "CC-BY-4.0",
    attribution: "Deutscher Wetterdienst",
    privacyUrl: "https://www.dwd.de/privacy",
  } as FeedDefinition;
  const accepts = (f: object) =>
    regionFileSchema(hazardsFeedShape).safeParse({ feeds: [f] }).success;
  expect(accepts(feed)).toBe(true);
  expect(accepts({ ...feed, layout: { lon: "x", lat: "y" } })).toBe(false);
});

test("the DWD and ECCC feeds are valid hazards feeds", () => {
  expect(dwdFeed().id).toBe("de-dwd-alerts");
  expect(ecccFeed().id).toBe("ca-eccc-alerts");
  // The walk's first endpoint is a URL, so the feed has a homepage.
  expect(ecccFeed().homepage).toBe("https://dd.example.org");
});

test("every catalogue feed passes the domain's lint", () => {
  for (const f of hazardsCatalogue().values()) {
    expect(hazardsDomain.lintFeed?.(f as unknown as FeedDefinition) ?? [], f.id).toEqual([]);
  }
});

test("the domain renders its catalogue JSON Schema", () => {
  expect(JSON.stringify(regionFileJsonSchema(hazardsDomain))).toContain("freshnessWindowSec");
});

test("a format without a payload parses to nothing, and a situations format says so in its accounting", () => {
  const ctx = { fetchedAt: "2026-10-08T22:00:00Z", cadenceSec: 300, reference: {} };
  for (const [id, format] of Object.entries(hazardsReaders)) {
    if (hazardsDomain.slots[id]?.state) {
      expect(() => format.parse(dwdFeed(), {}, ctx), id).toThrow(/acquisition|answers/);
      continue;
    }
    if (id === "nsw-rfs") {
      expect(() => format.parse(dwdFeed(), {}, ctx)).toThrow(/distribution/);

      continue;
    }
    const out = format.parse(dwdFeed(), {}, ctx);
    expect(out.situations).toEqual([]);
    expect(out.features).toEqual([]);
    expect(out.observations).toEqual([]);
    expect(out.offers).toEqual([]);
    if (hazardsDomain.slots[id]?.kind === "situations") {
      expect(out.records, id).toMatchObject({ inputCount: 0, accepted: 0, terminal: 0 });
    }
  }
});
