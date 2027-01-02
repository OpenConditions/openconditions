import { describe, expect, test } from "vitest";
import { defineDomain } from "../catalog/domain.js";
import { feedBaseShape } from "../catalog/schema.js";
import { defineImporter, servedSlots, wholeBody, wholeText } from "../define-importer.js";
import { emptyParseOutput } from "../parse-output.js";
import { readerFeed } from "../reader-feed.js";
import { recordSkipped } from "../skips.js";
import { catalogFeed } from "./helpers/catalog-feed.js";

describe("defineImporter", () => {
  const importer = defineImporter({
    family: "charging/ocpi",
    slots: {
      "charging/ocpi": {
        full: (feed) => {
          recordSkipped(feed.id, "malformed", 2);
          return emptyParseOutput();
        },
        status: () => ({ observations: [], rejected: 0 }),
      },
      "charging/myfah": { reference: { stations: wholeText((text) => text.length) } },
    },
  });

  test("states what it serves", () => {
    expect(servedSlots(importer)).toEqual([
      { slot: "charging/myfah", modes: ["reference"], decoders: ["stations"], plan: false },
      { slot: "charging/ocpi", modes: ["full", "status"], decoders: [], plan: false },
    ]);
  });

  test("hands out the skips of its own readers, once", () => {
    const feed = { id: "xx-a-charging" } as Parameters<
      NonNullable<(typeof importer.slots)[string]["full"]>
    >[0];
    importer.slots["charging/ocpi"]?.full?.(feed, {}, { fetchedAt: "", reference: {} });
    expect(importer.drainSkips("xx-a-charging")).toEqual({ malformed: 2 });
    expect(importer.drainSkips("xx-a-charging")).toEqual({});
  });

  test("refuses a slot key without a domain and a slot without a decoder", () => {
    const full = () => emptyParseOutput();
    expect(() => defineImporter({ family: "charging/x", slots: { ocpi: { full } } })).toThrow();
    expect(() => defineImporter({ family: "charging/x", slots: { "charging/x": {} } })).toThrow(
      "binds no decoder",
    );
  });
});

test("binds auxiliary operations, without a slot, by key", () => {
  const read = wholeBody((body, { times }) => [{ text: body.toString().repeat(Number(times)) }]);
  const importer = defineImporter({ family: "roads/osm", auxiliary: { "roads/osm-ways": read } });
  expect(servedSlots(importer)).toEqual([]);
  const reader = importer.auxiliary["roads/osm-ways"]!({ times: 2 });
  expect(reader.write(Buffer.from("a"))).toEqual([]);
  expect(reader.write(Buffer.from("b"))).toEqual([]);
  expect(reader.close()).toEqual([{ text: "abab" }]);
  expect(() => defineImporter({ family: "roads/osm", auxiliary: { ways: read } })).toThrow();
});

test("a reference decoder that needs its document whole is handed all of it", () => {
  const reader = wholeText((text) => JSON.parse(text))();
  reader.write('{"a":');
  reader.write("1}");
  expect(reader.close()).toEqual({ a: 1 });
});

test("a reader sees a feed's public and domain fields, never how it is fetched", () => {
  const domain = defineDomain({
    id: "roads",
    products: ["events"],
    feedShape: { ...feedBaseShape, timezone: feedBaseShape.name.optional() },
    slots: [],
  });
  const feed = catalogFeed({
    domain: "roads",
    operator: "x",
    product: "events",
    name: "X",
    format: "json",
    endpoints: {
      main: {
        url: "https://example.org/feed?key=${api_key}",
        cadenceSec: 60,
        headers: { Authorization: "Bearer ${api_key}" },
      },
    },
    auth: { kind: "bearer", credential: "api_key" },
    credentials: { api_key: { title: "Key" } },
    file: "/etc/openconditions/feeds/roads/xx.jsonc",
  });
  const seen = readerFeed({ ...feed, timezone: "Europe/Oslo" } as typeof feed, domain);
  expect(seen).toMatchObject({ id: feed.id, license: feed.license, timezone: "Europe/Oslo" });
  expect(seen.endpoints).toEqual({ main: {} });
  expect(JSON.stringify(seen)).not.toMatch(/api_key|example\.org|etc|Bearer/);
});
