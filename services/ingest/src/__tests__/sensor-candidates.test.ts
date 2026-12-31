import { type LngLat, polylineLengthM, type SpineSegment } from "@openconditions/road-network";
import { describe, expect, it } from "vitest";
import {
  MAX_CANDIDATES,
  matchSite as resolveSite,
  type SensorLocation,
} from "../pipeline/sensor-candidates.js";

function matchSite(...args: Parameters<typeof resolveSite>) {
  return resolveSite(...args).matches;
}

function edge(id: number, coords: LngLat[], ref: string | null = "A1"): SpineSegment {
  return {
    segmentId: String(id),
    wayId: id,
    dir: "f",
    coords,
    lengthM: polylineLengthM(coords),
    highway: "motorway",
    ref,
  };
}

const a: LngLat = [0, 0],
  b: LngLat = [0.002, 0],
  c: LngLat = [0.004, 0];
const site: SensorLocation = {
  geometry: { type: "LineString", coordinates: [a, c] },
  direction: { value: "positive", basis: "geometry" },
};
const point: SensorLocation = { geometry: { type: "Point", coordinates: b } };
const east = edge(1, [a, c]),
  west = edge(2, [c, a]);

describe("sensor candidate evidence", () => {
  it("resolves all compass headings on coincident twins independently of candidate order", () => {
    for (const [i, compass] of ["N", "NE", "E", "SE", "S", "SW", "W", "NW"].entries()) {
      const angle = (Math.PI * i) / 4;
      const v: LngLat = [Math.sin(angle) * 0.001, Math.cos(angle) * 0.001];
      const opposite: LngLat = [-v[0], -v[1]];
      const forward = edge(10, [opposite, v]),
        back = edge(11, [v, opposite]);
      const location = {
        geometry: { type: "Point", coordinates: a },
        direction: { basis: "compass", value: "unknown", compass },
      };
      for (const nearby of [
        [forward, back],
        [back, forward],
      ]) {
        expect(matchSite(location, nearby, 35), compass).toMatchObject([{ segment_id: "10" }]);
      }
    }
  });

  it("uses a stated heading even on a line drawn the other way, never an unidentified axis", () => {
    expect(
      matchSite(
        { ...site, direction: { basis: "bearing", value: "unknown", bearingDeg: 270 } },
        [east, west],
        35,
      ),
    ).toMatchObject([{ segment_id: "2" }]);
    expect(
      matchSite({ ...site, direction: { basis: "alert_c", value: "positive" } }, [east], 35),
    ).toEqual([]);
    expect(matchSite(point, [east, west], 35)).toEqual([]);
    expect(
      matchSite(
        point,
        Array.from({ length: MAX_CANDIDATES + 1 }, (_, i) =>
          edge(i, [
            [0, i * 0.0001],
            [0.004, i * 0.0001],
          ]),
        ),
        35,
      ),
    ).toEqual([]);
  });

  it("rejects gaps, competing paths, a conflicting interior reference and graph-only detours", () => {
    const first = edge(3, [a, b]),
      last = edge(4, [b, c]);
    for (const segments of [
      [first, edge(5, [[0.00201, 0], c])],
      [first, last, edge(6, [b, c])],
      [first, edge(7, [b, [0.003, 0.0006], c])],
      [edge(8, [a, [0.001, 0.0006], b, c])],
      [first, edge(9, [b, c], "N 1")],
    ])
      expect(matchSite({ ...site, roads: [{ ref: "a-1" }] }, segments, 35)).toEqual([]);
  });

  it("does not accept an unrelated unsigned road through a second name-only road field", () => {
    expect(matchSite({ ...point, roads: [{ ref: "A 2" }, {}] }, [east], 35)).toEqual([]);
    expect(matchSite({ ...point, roads: [{ carriageway: "parallel" }] }, [east], 35)).toEqual([]);
  });

  it("rejects a short cross street used to bridge two parallel ways", () => {
    const d: LngLat = [0.002005, 0.0001];
    const jog = [edge(1, [a, b]), edge(2, [b, d]), edge(3, [d, [0.004, 0.0001]])];
    expect(matchSite(site, jog, 35)).toEqual([]);
  });

  it("checks a clipped bend against the whole link, respecting a custom radius", () => {
    const path: LngLat[] = [[0.001, 0], b, [0.002, 0.002]];
    const bent = edge(3, [a, b, [0.002, 0.003]]);
    const link = { ...site, geometry: { type: "LineString", coordinates: path } };
    expect(matchSite(link, [bent], 10)).toMatchObject([
      { segment_id: "3", from_fraction: expect.closeTo(0.2), to_fraction: expect.closeTo(0.8) },
    ]);
    expect(
      matchSite(
        { ...point, geometry: { type: "Point", coordinates: [0.002, 0.00015] } },
        [east],
        10,
      ),
    ).toEqual([]);
  });
});

it("distinguishes a 200 m link, a 4 km link and a counter at their common midpoint", () => {
  const way = edge(123, [a, [0.036, 0]]);
  const link = (start: number, end: number) =>
    matchSite(
      {
        ...site,
        geometry: {
          type: "LineString",
          coordinates: [
            [start, 0],
            [end, 0],
          ],
        },
      },
      [way],
      35,
    );
  expect(link(0.0171, 0.0189)).toMatchObject([
    { from_fraction: expect.closeTo(0.475, 8), to_fraction: expect.closeTo(0.525, 8) },
  ]);
  expect(link(0, 0.036)).toMatchObject([{ from_fraction: 0, to_fraction: 1 }]);
  expect(
    matchSite({ geometry: { type: "Point", coordinates: [0.018, 0] } }, [way], 35),
  ).toMatchObject([{ from_fraction: expect.closeTo(0.5), to_fraction: expect.closeTo(0.5) }]);
});

it("uses the same line measure as PostGIS when clipping a high-latitude bend", () => {
  const way = edge(42, [
    [5, 60],
    [5.01, 60],
    [5.01, 60.01],
  ]);
  expect(
    matchSite(
      {
        ...site,
        geometry: {
          type: "LineString",
          coordinates: [
            [5.01, 60],
            [5.01, 60.01],
          ],
        },
      },
      [way],
      35,
    ),
  ).toMatchObject([{ from_fraction: expect.closeTo(0.5, 8), to_fraction: 1 }]);
});

it("distinguishes a tie from missing, incompatible and over-budget candidates", () => {
  expect(resolveSite(point, [east, west], 35).reason).toBe("ambiguous");
  expect(resolveSite(point, [], 35).reason).toBe("no_nearby_road");
  expect(resolveSite(point, Array(MAX_CANDIDATES + 1).fill(east), 35).reason).toBe("search_limit");
  expect(resolveSite({ ...point, roads: [{ ref: "N1" }] }, [east], 35).reason).toBe(
    "road_reference",
  );
  expect(
    resolveSite({ ...point, roads: [{ ref: "A1", carriageway: "entry" }] }, [east], 35).reason,
  ).toBe("carriageway");
  expect(
    resolveSite(
      { ...point, direction: { basis: "compass", value: "unknown", compass: "N" } },
      [east],
      35,
    ).reason,
  ).toBe("direction");
  expect(resolveSite(site, [edge(1, [a, b])], 35).reason).toBe("no_continuous_path");
  expect(resolveSite(site, [east], 35).reason).toBeNull();
});
