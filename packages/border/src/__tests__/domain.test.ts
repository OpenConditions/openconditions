import { feedBaseShape } from "@openconditions/ingest-framework";
import { expect, test } from "vitest";
import { BORDER_PRODUCTS, borderDomain } from "../descriptor.js";
import { borderCatalogue } from "./helpers/border-feed.js";
import { borderReaders } from "./helpers/readers.js";

test("borderDomain registers the formats with what they produce", () => {
  expect(borderDomain.id).toBe("border");
  expect(BORDER_PRODUCTS).toEqual(["waits"]);
  expect(borderDomain.feedShape).toEqual(feedBaseShape);
  expect(Object.keys(borderDomain.slots).sort()).toEqual(["cbp-bwt", "cbsa-bwt", "granica-html"]);
  for (const [code, format] of Object.entries(borderDomain.slots)) {
    expect(format.id).toBe(code);
    expect(format.kind).toBe("features");
    expect(format.products).toEqual(["waits"]);
    const html = code === "granica-html" ? { html: true } : {};
    expect(format.roles).toEqual({ main: { required: true, ...html } });
    expect(format.produces).toEqual({
      kinds: ["border_crossing", "lane_group"],
      properties: code === "cbp-bwt" ? ["border.wait", "facility.open_status"] : ["border.wait"],
    });
  }
});

test("a format without a payload parses to nothing", () => {
  const ctx = { fetchedAt: "2026-10-14T23:40:00Z", cadenceSec: 900, reference: {} };
  for (const [id, format] of Object.entries(borderReaders)) {
    if (id === "granica-html") {
      expect(() => format.parse({} as never, {}, ctx)).toThrow();
      continue;
    }
    const out = format.parse({} as never, {}, ctx);
    expect(out.features).toEqual([]);
    expect(out.observations).toEqual([]);
  }
});

test("the catalogue holds one feed per agency, each in its format", () => {
  const feeds = [...borderCatalogue().values()].map((f) => [f.id, f.format, f.license]);
  expect(feeds.sort()).toEqual([
    ["ca-cbsa-waits", "cbsa-bwt", "OGL-Canada-2.0"],
    ["pl-granica-waits", "granica-html", "CC-BY-4.0"],
    ["us-cbp-waits", "cbp-bwt", "LicenseRef-US-Gov-Public-Domain"],
  ]);
});
