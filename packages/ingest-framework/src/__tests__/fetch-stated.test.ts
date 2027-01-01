import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { statedMore } from "../fetch-stated.js";

const URL_ALL = "https://example.test/list";
const json = (value: unknown) => Buffer.from(JSON.stringify(value));
const features = (count: number, over: object = {}) =>
  json({ type: "FeatureCollection", features: Array.from({ length: count }, () => ({})), ...over });

describe("an answer without paging", () => {
  it.each<[string, string, Buffer, Record<string, string>, RegExp]>([
    [
      "ArcGIS cut at its own cap",
      URL_ALL,
      features(2, { exceededTransferLimit: true }),
      {},
      /there is more/,
    ],
    [
      "ArcGIS as GeoJSON",
      URL_ALL,
      features(2, { properties: { exceededTransferLimit: true } }),
      {},
      /there is more/,
    ],
    [
      "a WFS that matched more",
      URL_ALL,
      features(2, { numberMatched: 3 }),
      {},
      /2 of the 3 records/,
    ],
    ["GeoServer", URL_ALL, features(2, { totalFeatures: 3 }), {}, /2 of the 3 records/],
    ["CKAN", URL_ALL, json({ result: { total: 9, records: [1] } }), {}, /1 of the 9 records/],
    [
      "a list with a token for the rest",
      URL_ALL,
      json({ disruptions: [1], nextPageDetails: { hasMoreRecords: true } }),
      {},
      /there is more/,
    ],
    [
      "OGC API Features",
      URL_ALL,
      features(1, { links: [{ rel: "self" }, { rel: "next" }] }),
      {},
      /names a next page/,
    ],
    ["OCPI by its header", URL_ALL, json({ data: [1, 2] }), { "X-Total-Count": "5" }, /2 of the 5/],
    [
      "a next page in the header",
      URL_ALL,
      Buffer.from("a;b"),
      { Link: '<https://example.test/list?offset=2>; rel="next"' },
      /names a next page/,
    ],
    ["as many as were asked for", `${URL_ALL}?$top=2`, json([1, 2]), {}, /asked for at most \(2\)/],
    [
      "as many as were asked for, in an envelope",
      `${URL_ALL}?limit=2`,
      json({ response: { docs: [1, 2] } }),
      {},
      /asked for at most/,
    ],
  ])("says that it lacks records: %s", (_what, url, body, headers, why) => {
    expect(statedMore(url, body, new Headers(headers))).toMatch(why);
  });

  it.each<[string, string, Buffer, Record<string, string>]>([
    ["all that matched", URL_ALL, features(3, { numberMatched: 3, numberReturned: 3 }), {}],
    ["a number nobody knows", URL_ALL, features(3, { numberMatched: "unknown" }), {}],
    ["fewer than were asked for", `${URL_ALL}?limit=10`, json({ data: [1, 2] }), {}],
    ["no limit", `${URL_ALL}?limit=-1`, json([1]), {}],
    ["totals of its records", URL_ALL, json({ lots: [{ total: 500, free: [1] }] }), {}],
    ["its own total", URL_ALL, json({ data: [1, 2] }), { "X-Total-Count": "2" }],
    ["text that is no JSON", `${URL_ALL}?limit=1`, Buffer.from("<a/>"), {}],
    ["JSON that breaks off", `${URL_ALL}?limit=1`, Buffer.from("[1"), {}],
    ["a header nobody can read", URL_ALL, json([1]), { Link: "next" }],
    [
      "a total that is met beside a link to a page with nothing",
      `${URL_ALL}?limit=2`,
      features(2, { numberMatched: 2, links: [{ rel: "next" }] }),
      {},
    ],
  ])("is taken for whole with %s", (_what, url, body, headers) => {
    expect(statedMore(url, body, new Headers(headers))).toBeUndefined();
  });

  it("finds in what publishers were recorded to send only what was cut for the fixture", () => {
    const packages = new URL("../../../", import.meta.url).pathname;
    const files = [
      "roads",
      "charging",
      "parking",
      "fuel",
      "cameras",
      "hazards",
      "weather",
      "vehicles",
    ]
      .map((name) => join(packages, name, "src/__tests__/fixtures"))
      .flatMap((root) =>
        readdirSync(root, { recursive: true, encoding: "utf8" }).map((path) => join(root, path)),
      )
      .filter((path) => /\.(?:geo)?json$/.test(path) && statSync(path).isFile());
    expect(files.length).toBeGreaterThan(100);
    const found = files
      .filter((path) => statedMore(URL_ALL, readFileSync(path)) !== undefined)
      .map((path) => path.slice(packages.length).replace("src/__tests__/fixtures/", ""));
    expect(found.sort()).toEqual([
      "cameras/no-vegvesen-cctvsimple.json",
      "charging/au-vic.geojson",
      "charging/be-vlg-mow.json",
      "roads/brussels-be/traffic_events.geojson",
      "roads/trafficsa-au/events.geojson",
      "roads/vegagerdin-is/pointincident.geojson",
      "weather/eccc/caab.json",
      "weather/eccc/marine.json",
    ]);
  });
});
