import { drainSkipped } from "@openconditions/ingest-framework";
import { describe, expect, it } from "vitest";
import { featuresToRoadEvents } from "../geojson.js";
import { parseIbi511, parseIbi511Conditions } from "../ibi511.js";
import type { GeoJsonMapping } from "../model.js";
import { parseEvents } from "./helpers/readers.js";
import { roadFeed } from "./helpers/road-feed.js";

const src = { id: "test-events", attribution: "test", license: "CC0-1.0" };
const point = { type: "Point" as const, coordinates: [7, 52] };

describe("mapped GeoJSON event fields", () => {
  const read = (
    properties: Record<string, unknown>,
    geojson: GeoJsonMapping,
    geometry: typeof point | null = point,
  ) =>
    featuresToRoadEvents([{ properties, geometry }], undefined, { ...src, geojson }, "geojson")[0];
  const fields = { lonField: "x", latField: "y" };
  const ends = { startLonField: "x", startLatField: "y", endLonField: "x2", endLatField: "y2" };

  it.each([null, "", "  ", false, [], [3]].map((x) => ({ x })))(
    "falls back to the feature for a missing or nonscalar coordinate (%#)",
    ({ x }) => {
      expect(read({ x, y: 2 }, fields)?.geometry).toEqual(point);
      expect(read({ x: 1, y: x, x2: 3, y2: 4 }, ends, null)).toBeUndefined();
    },
  );

  it("uses explicit zero and numeric strings for points and lines", () => {
    expect(read({ x: 0, y: "0" }, fields)?.geometry).toEqual({
      type: "Point",
      coordinates: [0, 0],
    });
    expect(read({ x: "7", y: 0, x2: 0, y2: "52" }, ends, null)?.geometry).toEqual({
      type: "LineString",
      coordinates: [
        [7, 0],
        [0, 52],
      ],
    });
  });

  it("folds configured type keys and gives exact spellings priority", () => {
    const mapping = {
      typeField: "kind",
      typeMap: { ACC: "accident", Acc: "roadworks", Crash: "incident.accident.multi_vehicle" },
    } as const;
    expect(read({ kind: "Acc" }, mapping)?.type).toBe("roadworks");
    expect(read({ kind: "acc" }, mapping)?.type).toBe("accident");
    expect(read({ kind: "CRASH" }, mapping)?.situation?.classification?.subtype).toBe(
      "multi_vehicle",
    );
    expect(read({ kind: "constructor" }, mapping)?.type).toBe("other");
    expect(
      read({ kind: "aCc" }, { typeField: "kind", typeMap: { ACC: "accident", acc: "hazard" } })
        ?.type,
    ).toBe("hazard");
  });
});

describe("IBI511 polyline boundaries", () => {
  const event = (EncodedPolyline: string) =>
    parseIbi511(
      JSON.stringify([
        { ID: 1, EventType: "Closures", Longitude: 7, Latitude: 52, EncodedPolyline },
      ]),
      src,
    )[0];
  it.each(["?", "_", "?_", "???", "??_", "?!", "_______??", "~~~~~@?"])(
    "uses the supplied point when a delta is incomplete or invalid (%s)",
    (input) => {
      expect(event(input)?.geometry).toEqual(point);
    },
  );

  it("accepts a complete pair of zero deltas", () => {
    expect(event("??")?.geometry).toEqual({ type: "Point", coordinates: [0, 0] });
  });

  it("does not turn a truncated condition path into a line", () => {
    expect(
      parseIbi511Conditions(JSON.stringify([{ Condition: "Icy", EncodedPolyline: "???" }]), src),
    ).toEqual([]);
  });
});

it.each(["constructor", "__proto__"])(
  "treats inherited LTA type %s as unknown and still drafts the following incident",
  (Type) => {
    const feed = roadFeed({ format: "lta", id: "test-lta-events" });
    const payload = {
      value: [
        { Type, Longitude: 7, Latitude: 52 },
        { Type: "Accident", Longitude: 8, Latitude: 53 },
      ],
    };
    const out = parseEvents(feed, [Buffer.from(JSON.stringify(payload))]);
    expect(out.situations.map((s) => s["kind"])).toEqual(["other", "incident"]);
    expect(drainSkipped(feed.id)).toEqual({ unknown_value: 1 });
  },
);
