import { describe, expect, test } from "vitest";
import * as grid from "../catalog/cells.js";

const { cellRadiusKm, cellValues, liesAt } = grid;
type Box = Parameters<typeof grid.cellCount>[0];
const WORLD: Box = [-180, -90, 180, 90];
const cellCount = (box: Box, deg: number, within = WORLD) => grid.cellCount(box, deg, within);
const cellsCovering = (box: Box, deg: number, within = WORLD) =>
  grid.cellsCovering(box, deg, within);

describe("cells", () => {
  test("cells tile a bbox on a fixed grid", () => {
    const cells = cellsCovering([13.3, 52.45, 13.55, 52.6], 0.25);
    expect(cells.map((c) => c.id)).toEqual([
      "0.25/53/209",
      "0.25/54/209",
      "0.25/53/210",
      "0.25/54/210",
    ]);
    expect(cells[0]).toMatchObject({ west: 13.25, south: 52.25, east: 13.5, north: 52.5 });
  });

  test("a bbox ending on a grid line does not take the next cell", () => {
    expect(cellsCovering([13.25, 52.25, 13.5, 52.5], 0.25).map((c) => c.id)).toEqual([
      "0.25/53/209",
    ]);
  });

  test("a bbox edge on a 0.1 grid line adds no spurious cell", () => {
    expect(cellsCovering([0.3, 0.3, 0.5, 0.5], 0.1).map((c) => c.id)).toEqual([
      "0.1/3/3",
      "0.1/4/3",
      "0.1/3/4",
      "0.1/4/4",
    ]);
  });

  test("negative coordinates on grid lines add no spurious cell", () => {
    expect(cellsCovering([-0.5, -0.5, -0.3, -0.3], 0.1).map((c) => c.id)).toEqual([
      "0.1/-5/-5",
      "0.1/-4/-5",
      "0.1/-5/-4",
      "0.1/-4/-4",
    ]);
    expect(cellsCovering([-0.3, 0.3, 0.1, 0.4], 0.1).map((c) => c.id)).toEqual([
      "0.1/-3/3",
      "0.1/-2/3",
      "0.1/-1/3",
      "0.1/0/3",
    ]);
  });

  test("rejects unrepresentable grids before counting or walking them", () => {
    expect(() => cellCount([1, 0, 1, 0], 1e-16)).toThrow(RangeError);
    expect(() => cellCount([0, 0, 1e16, 1], 1, [0, 0, 1e16, 1])).toThrow(RangeError);
    expect(() => cellsCovering([0, 0, 0, 0], 1e-10)).toThrow(RangeError);
    expect(cellsCovering([1, 0, 1, 0], 1e-9)).toEqual([
      expect.objectContaining({ west: 1, south: 0, east: 1.000000001, north: 1e-9 }),
    ]);
  });

  test("cell edges carry no float noise", () => {
    const [cell] = cellsCovering([0.35, 0.35, 0.36, 0.36], 0.1);
    expect(cell).toMatchObject({ west: 0.3, south: 0.3, east: 0.4, north: 0.4 });
  });

  test("cellCount counts the cells cellsCovering builds, without building them", () => {
    const boxes: [number, number, number, number][] = [
      [13.3, 52.45, 13.55, 52.6],
      [13.25, 52.25, 13.5, 52.5],
      [0.3, 0.3, 0.5, 0.5],
      [-0.5, -0.5, -0.3, -0.3],
      [-0.3, 0.3, 0.1, 0.4],
      [0.35, 0.35, 0.36, 0.36],
      [8, 49, 8, 49],
    ];
    for (const box of boxes) {
      for (const deg of [0.1, 0.25]) {
        expect(cellCount(box, deg)).toBe(cellsCovering(box, deg).length);
      }
    }
    // The whole world on a 0.1° grid: 3600 x 1800 cells, counted at once.
    expect(cellCount([-180, -90, 180, 90], 0.1)).toBe(6_480_000);
  });

  test("a cell's radius reaches its corners", () => {
    expect(cellRadiusKm({ id: "x", west: 0, south: 0, east: 0.25, north: 0.25 })).toBeCloseTo(
      19.7,
      0,
    );
  });

  test("a point on the far edge of the world or of a coverage takes the last cell inside it", () => {
    const [northEast] = cellsCovering([180, 90, 180, 90], 0.1);
    expect(northEast).toEqual({
      id: "0.1/1799/899",
      west: 179.9,
      south: 89.9,
      east: 180,
      north: 90,
    });
    const [southWest] = cellsCovering([-180, -90, -180, -90], 0.1);
    expect(southWest).toMatchObject({ west: -180, south: -90, east: -179.9, north: -89.9 });
    const coverage: Box = [5.8, 47.2, 15, 55.25];
    expect(cellsCovering([15, 55.25, 15, 55.25], 0.25, coverage)).toEqual([
      { id: "0.25/59/220", west: 14.75, south: 55, east: 15, north: 55.25 },
    ]);
    expect(cellCount([15, 55.25, 15, 55.25], 0.25, coverage)).toBe(1);
  });

  test("a cell asks for nothing outside the coverage, by its edges or around its centre", () => {
    const coverage: Box = [5.8, 47.2, 15.1, 55.1];
    const [corner] = cellsCovering([15.05, 55.05, 15.1, 55.1], 0.25, coverage);
    expect(corner).toEqual({ id: "0.25/60/220", west: 15, south: 55, east: 15.1, north: 55.1 });
    const values = cellValues(corner!);
    expect(values).toMatchObject({ north: "55.1", east: "15.1", lat: "55.05", lon: "15.05" });
    expect(Number(values.radiusKm)).toBeLessThan(7);
    // The id is that of the grid cell, wherever the coverage ends.
    expect(cellsCovering([15.05, 55.05, 15.1, 55.1], 0.25)[0]!.id).toBe(corner!.id);
  });
});

describe("where a place of a cell's answer lies", () => {
  const cell = { id: "0.1/80/490", west: 8, south: 49, east: 8.1, north: 49.1 };
  const point = (lon: number, lat: number) => ({ type: "Point", coordinates: [lon, lat] });

  test("is the cell, its edges included", () => {
    for (const at of [point(8, 49), point(8.1, 49.1), point(8.05, 49.05)])
      expect(liesAt(at, cell)).toBe(true);
    for (const at of [point(7.9999, 49), point(8.05, 49.1001), point(0, 0)])
      expect(liesAt(at, cell)).toBe(false);
  });

  test("is as far beyond it as the format reaches", () => {
    const [near, far] = [point(8.16, 49.05), point(8.2, 49.05)];
    expect([liesAt(near, cell, 5), liesAt(far, cell, 5)]).toEqual([true, false]);
    // The circle has its centre in the cell's, and its edge at the corners.
    expect(liesAt(point(8.13, 49.05), cell, "circle")).toBe(true);
    expect(liesAt(point(8.13, 49.13), cell, "circle")).toBe(false);
  });

  test("is found across the antimeridian", () => {
    const last = { id: "0.1/1799/0", west: 179.9, south: 0, east: 180, north: 0.1 };
    expect(liesAt(point(-179.98, 0.05), last, 5)).toBe(true);
    expect(liesAt(point(-179.9, 0.05), last, 5)).toBe(false);
  });

  test("is that of any part of an object, and of none without a position", () => {
    const line = (...coordinates: number[][]) => ({ type: "LineString", coordinates });
    expect(liesAt(line([7.9, 49.05], [8.3, 49.05]), cell)).toBe(true);
    expect(liesAt(line([7.5, 49.05], [7.9, 49.05]), cell)).toBe(false);
    expect(liesAt({ type: "GeometryCollection", geometries: [point(8.05, 49.05)] }, cell)).toBe(
      true,
    );
    for (const nowhere of [undefined, null, {}, line(), point(Number.NaN, 49)])
      expect(liesAt(nowhere, cell, 25)).toBe(false);
  });
});
