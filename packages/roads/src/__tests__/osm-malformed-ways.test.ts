import { describe, expect, it } from "vitest";
import { parseOverpassWays } from "../overpass.js";
import { parseOsmiumGeojsonSeq } from "../pbf-geojson.js";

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

  it("tolerates a null Overpass document", () => {
    expect(parseOverpassWays("null")).toEqual([]);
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
