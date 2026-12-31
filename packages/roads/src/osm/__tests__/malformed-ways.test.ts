import type { OsmWay } from "@openconditions/road-network";
import { describe, expect, it } from "vitest";
import { readItems } from "../../__tests__/helpers/auxiliary.js";
import { osmiumWays } from "../osmium.js";
import { overpassWays } from "../overpass.js";

const parseOverpassWays = (body: string) => readItems<OsmWay>(overpassWays, body);
const parseOsmiumGeojsonSeq = (body: string) => readItems<OsmWay>(osmiumWays, body);

describe("OSM reader recovery", () => {
  const way = {
    type: "way",
    id: 9,
    geometry: [
      { lon: 7, lat: 52 },
      { lon: 8, lat: 53 },
    ],
  };
  const overpass = (...elements: unknown[]) => parseOverpassWays(JSON.stringify({ elements }));

  it("refuses a null Overpass document", () => {
    expect(() => parseOverpassWays("null")).toThrow(/no elements array/);
  });

  it("keeps a valid Overpass way after a null element", () => {
    expect(overpass(null, way)).toMatchObject([{ wayId: 9 }]);
  });

  it("ignores non-string speed tags without dropping the way or later speeds", () => {
    const ways = overpass(
      { ...way, tags: { maxspeed: 60 } },
      { ...way, id: 10, tags: { maxspeed: "60" } },
    );
    expect(ways.map((w) => [w.wayId, w.maxspeedKph])).toEqual([
      [9, undefined],
      [10, 60],
    ]);
  });

  const feature = (id: string) =>
    JSON.stringify({
      type: "Feature",
      id,
      geometry: {
        type: "LineString",
        coordinates: [
          [7, 52],
          [8, 53],
        ],
      },
    });
  it.each(["null", feature("w"), feature("w  ")])(
    "skips invalid osmium rows and keeps the following typed way (%#)",
    (bad) => {
      expect(parseOsmiumGeojsonSeq(`${bad}\n${feature("w9")}`).map((w) => w.wayId)).toEqual([9]);
    },
  );
});
