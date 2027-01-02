import type { OsmWay } from "@openconditions/road-network";
import { describe, expect, it } from "vitest";
import { readItems } from "../../__tests__/helpers/auxiliary.js";
import { overpassMaxspeed, overpassWays } from "../overpass.js";

const parseOverpassWays = (body: string) => readItems<OsmWay>(overpassWays, body);

describe("overpassWays", () => {
  it("parses a way's inline geometry, oneway and maxspeed", () => {
    const body = JSON.stringify({
      elements: [
        {
          type: "way",
          id: 5,
          tags: { highway: "motorway", oneway: "yes", ref: "A12", maxspeed: "100" },
          geometry: [
            { lat: 52.0, lon: 5.0 },
            { lat: 52.1, lon: 5.1 },
          ],
        },
      ],
    });
    const [w] = parseOverpassWays(body);
    expect(w).toBeDefined();
    expect(w).toMatchObject({
      wayId: 5,
      highway: "motorway",
      oneway: true,
      ref: "A12",
      maxspeedKph: 100,
    });
    expect(w!.coords).toEqual([
      [5.0, 52.0],
      [5.1, 52.1],
    ]);
  });

  it("drops ways with <2 nodes and non-way elements", () => {
    expect(
      parseOverpassWays(
        JSON.stringify({
          elements: [
            { type: "node", id: 1 },
            { type: "way", id: 2, geometry: [{ lat: 1, lon: 1 }] },
          ],
        }),
      ),
    ).toEqual([]);
  });

  it.each([
    ["is no JSON", "not json", /body is not JSON/],
    ["is empty", "", /body is not JSON/],
    ["breaks off after an element", '{"elements":[{"type":"node"}', /body is not JSON/],
    ["breaks off inside one", '{"elements":[{"type":"no', /body is not JSON/],
    ["goes on after its end", '{"elements":[]}}', /body is not JSON/],
    ["has an element that is no JSON", '{"elements":[{type:1}]}', /body is not JSON/],
    ["lists no elements", '{"version":0.6}', /no elements array/],
    ["lists them elsewhere", '{"osm3s":{"elements":[{"type":"way"}]}}', /no elements array/],
    [
      "was given up by Overpass",
      '{"elements":[],"remark":"runtime error: Query timed out"}',
      /Query timed out/,
    ],
  ])("refuses an answer that %s", (_what, body, reason) => {
    expect(() => parseOverpassWays(body)).toThrow(reason);
  });

  it("is not misled by brackets, quotes and escapes in a tag, nor by other arrays", () => {
    const tags = { highway: "primary", name: 'A "}]" \\ [{ Zürich\u2028', note: "\\" };
    const geometry = [
      { lat: 52, lon: 5 },
      { lat: 53, lon: 6 },
    ];
    const way = (id: number) => ({ type: "way", id, tags, geometry, bounds: { a: [[{}]] } });
    const body = {
      generator: 'says "elements": [',
      others: [way(1)],
      elements: [way(2), null, 3, [way(4)], way(5)],
      more: [way(6)],
    };
    for (const text of [JSON.stringify(body), JSON.stringify(body, null, 2)]) {
      const ways = parseOverpassWays(text);
      expect(ways.map((w) => w.wayId)).toEqual([2, 5]);
      expect(ways[0]!.name).toBe(tags.name);
    }
  });

  it("drops null/non-finite geometry nodes instead of crashing (large `out geom` quirk)", () => {
    const ways = parseOverpassWays(
      JSON.stringify({
        elements: [
          // A null node in the middle is dropped; two valid coords remain.
          {
            type: "way",
            id: 10,
            geometry: [{ lat: 1, lon: 1 }, null, { lat: 2, lon: 2 }],
            tags: { highway: "motorway" },
          },
          // Left with a single valid node → skipped like any short way.
          {
            type: "way",
            id: 11,
            geometry: [null, { lat: 3, lon: 3 }, { lat: null, lon: 4 }],
            tags: { highway: "primary" },
          },
        ],
      }),
    );
    expect(ways).toEqual([
      {
        wayId: 10,
        coords: [
          [1, 1],
          [2, 2],
        ],
        highway: "motorway",
        oneway: false,
      },
    ]);
  });
});

describe("overpassMaxspeed", () => {
  const limit = (...elements: unknown[]) =>
    readItems(overpassMaxspeed, JSON.stringify({ elements }));

  it("reads the first way's limit in km/h", () => {
    expect(limit({ tags: { maxspeed: "100" } }, { tags: { maxspeed: "50" } })).toEqual([
      { kph: 100 },
    ]);
  });

  it.each([
    ["no way", []],
    ["a zone", [{ tags: { maxspeed: "RO:urban" } }]],
    ["no text", [{ tags: { maxspeed: 50 } }, { tags: { maxspeed: "50" } }]],
    ["no tags", [{ type: "way" }]],
  ])("has none for %s", (_what, elements) => {
    expect(limit(...elements)).toEqual([]);
  });

  it("refuses an answer that is no JSON", () => {
    expect(() => readItems(overpassMaxspeed, "<html>")).toThrow(/body is not JSON/);
  });
});
