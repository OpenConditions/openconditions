import { describe, expect, it } from "vitest";
import { DirectionRef, datexLaneToIndex, locationSchemas } from "../kernel/location.js";
import { Geometry, Text, valueObjectSchemas } from "../kernel/scalars.js";
import { anyVocab } from "../kernel/vocab.js";

const { LocationRef } = locationSchemas(anyVocab, valueObjectSchemas(anyVocab));
const ok = (schema: { safeParse(v: unknown): { success: boolean } }, value: unknown) =>
  schema.safeParse(value).success;

describe("scalars", () => {
  it("requires a primary-language entry and a BCP 47 tag", () => {
    expect(ok(Text, [{ lang: "de", text: "Köln" }])).toBe(true);
    expect(ok(Text, [])).toBe(false);
    expect(ok(Text, [{ lang: "german", text: "Köln" }])).toBe(false);
  });

  it("accepts RFC 7946 geometries and rejects open rings and nested collections", () => {
    expect(ok(Geometry, { type: "Point", coordinates: [6.96, 50.94, 54] })).toBe(true);
    expect(ok(Geometry, { type: "Point", coordinates: [200, 50] })).toBe(false);
    const open = [
      [
        [0, 0],
        [1, 0],
        [1, 1],
        [0, 1],
      ],
    ];
    expect(ok(Geometry, { type: "Polygon", coordinates: open })).toBe(false);
    const nested = {
      type: "GeometryCollection",
      geometries: [{ type: "GeometryCollection", geometries: [] }],
    };
    expect(ok(Geometry, nested)).toBe(false);
  });

  it("requires both ends of a closed ring to have the same number of ordinates", () => {
    const ring = (first: number[], last: number[]) =>
      ok(Geometry, { type: "Polygon", coordinates: [[first, [1, 1], [1, 0], last]] });
    expect(ring([0, 0], [0, 0, 9])).toBe(false);
    expect(ring([0, 0, 9], [0, 0])).toBe(false);
    expect(ring([0, 0], [0, 0])).toBe(true);
    expect(ring([0, 0, 9], [0, 0, 9])).toBe(true);
  });

  it("rejects an empty polygon ring instead of throwing", () => {
    expect(ok(Geometry, { type: "Polygon", coordinates: [[]] })).toBe(false);
    expect(ok(Geometry, { type: "MultiPolygon", coordinates: [[[]]] })).toBe(false);
  });
});

describe("location", () => {
  it("forbids a signed direction on an axis-less basis", () => {
    expect(ok(DirectionRef, { value: "positive", basis: "compass", compass: "N" })).toBe(false);
    expect(ok(DirectionRef, { value: "unknown", basis: "compass", compass: "N" })).toBe(true);
    expect(ok(DirectionRef, { value: "positive", basis: "road_reference" })).toBe(true);
  });

  it("names the loop of a ring road, inner or outer only", () => {
    const loop = { value: "unknown", basis: "text", text: "inner-loop" };
    expect(ok(DirectionRef, { ...loop, loop: "inner" })).toBe(true);
    expect(ok(DirectionRef, { ...loop, loop: "outer" })).toBe(true);
    expect(ok(DirectionRef, { ...loop, loop: "clockwise" })).toBe(false);
  });

  it("keeps extent none, null geometry and geometryOrigin none consistent", () => {
    const none = { geometry: null, extent: "none", geometryOrigin: "none", fuzziness: "exact" };
    expect(ok(LocationRef, none)).toBe(true);
    expect(ok(LocationRef, { ...none, geometryOrigin: "source" })).toBe(false);
    const tmcOnly = { ...none, extent: "linear", tmc: { country: "DE", table: 1, code: 12345 } };
    expect(ok(LocationRef, tmcOnly)).toBe(true);
  });

  it("takes a linear reference on any linear feature, road or waterway", () => {
    const gauge = {
      geometry: { type: "Point", coordinates: [6.9633, 50.936949] },
      extent: "point",
      geometryOrigin: "source",
      fuzziness: "exact",
      linear: { system: "kilometre_post", ref: "RHEIN", from: 688 },
    };
    expect(ok(LocationRef, gauge)).toBe(true);
  });

  it("holds only osm:* ids in osm", () => {
    const base = {
      geometry: { type: "Point", coordinates: [8, 50] },
      extent: "point",
      geometryOrigin: "source",
      fuzziness: "exact",
    };
    expect(ok(LocationRef, { ...base, osm: [{ scheme: "osm:way", id: "1" }] })).toBe(true);
    expect(ok(LocationRef, { ...base, osm: [{ scheme: "gers", id: "1" }] })).toBe(false);
  });

  it.each([
    [1, { drivingSide: "right" as const, lanesTotal: 3 }, 3],
    [3, { drivingSide: "right" as const, lanesTotal: 3 }, 1],
    [1, { drivingSide: "right" as const }, null],
    [1, { drivingSide: "right" as const, lanesTotal: 3, numbering: "left_first" as const }, 1],
    [1, { drivingSide: "left" as const }, 1],
    [4, { drivingSide: "right" as const, lanesTotal: 3 }, null],
  ])("converts DATEX lane %i with %o to OC index %s", (lane, opts, index) => {
    expect(datexLaneToIndex(lane, opts)).toBe(index);
  });
});

describe("reported linear-reference length", () => {
  const location = {
    geometry: { type: "Point", coordinates: [21, 52.2] },
    extent: "point",
    geometryOrigin: "source",
    fuzziness: "exact",
  };
  it("carries reported metres separately from an unestablished end chainage", () => {
    expect(
      ok(LocationRef, {
        ...location,
        linear: {
          system: "kilometre_post",
          ref: "S7x",
          from: 0,
          reportedLengthM: 2750,
          authority: "GDDKiA",
        },
      }),
    ).toBe(true);
    expect(
      ok(LocationRef, {
        ...location,
        linear: { system: "kilometre_post", ref: "S7x", from: 0, reportedLengthM: -1 },
      }),
    ).toBe(false);
  });
});
