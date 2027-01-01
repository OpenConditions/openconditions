import type { Geometry, Position } from "geojson";
import type { Area } from "./selection.js";

/** A box in degrees with west at most east. */
export type Box = readonly [west: number, south: number, east: number, north: number];

/** The boxes an area stands for: two when it crosses the antimeridian. */
export function boxesOf([w, s, e, n]: Area): Box[] {
  return w < e
    ? [[w, s, e, n]]
    : [
        [w, s, 180, n],
        [-180, s, e, n],
      ];
}

const inside = ([x, y]: Position, [w, s, e, n]: Box): boolean =>
  x !== undefined && y !== undefined && x >= w && x <= e && y >= s && y <= n;

/** Whether the segment from `a` to `b` meets the box, its boundary included (Liang and Barsky). */
function segmentMeets(a: Position, b: Position, [w, s, e, n]: Box): boolean {
  const [ax, ay] = a as [number, number];
  const [bx, by] = b as [number, number];
  const dx = bx - ax;
  const dy = by - ay;
  let from = 0;
  let to = 1;
  for (const [step, room] of [
    [-dx, ax - w],
    [dx, e - ax],
    [-dy, ay - s],
    [dy, n - ay],
  ] as const) {
    if (step === 0) {
      if (room < 0) return false;
      continue;
    }
    const t = room / step;
    if (step < 0) from = Math.max(from, t);
    else to = Math.min(to, t);
    if (from > to) return false;
  }
  return true;
}

const lineMeets = (line: readonly Position[], box: Box): boolean =>
  line.length === 1
    ? inside(line[0] as Position, box)
    : line.some((p, i) => i > 0 && segmentMeets(line[i - 1] as Position, p, box));

/** Whether a point lies within the rings' area by the even-odd rule: a hole is outside. */
function withinRings([x, y]: readonly [number, number], rings: readonly Position[][]): boolean {
  let within = false;
  for (const ring of rings) {
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const [xi, yi] = ring[i] as [number, number];
      const [xj, yj] = ring[j] as [number, number];
      if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) within = !within;
    }
  }
  return within;
}

/** A polygon meets a box when an edge does, or when it holds the whole box. */
const polygonMeets = (rings: readonly Position[][], box: Box): boolean =>
  rings.some((ring) => lineMeets(ring, box)) || withinRings([box[0], box[1]], rings);

function geometryMeetsBox(geometry: Geometry, box: Box): boolean {
  switch (geometry.type) {
    case "Point":
      return inside(geometry.coordinates, box);
    case "MultiPoint":
      return geometry.coordinates.some((p) => inside(p, box));
    case "LineString":
      return lineMeets(geometry.coordinates, box);
    case "MultiLineString":
      return geometry.coordinates.some((line) => lineMeets(line, box));
    case "Polygon":
      return polygonMeets(geometry.coordinates, box);
    case "MultiPolygon":
      return geometry.coordinates.some((rings) => polygonMeets(rings, box));
    case "GeometryCollection":
      return geometry.geometries.some((member) => geometryMeetsBox(member, box));
  }
}

/**
 * Whether a geometry itself meets an area, as PostGIS' `ST_Intersects` answers
 * it: the box around a long trail never lets the trail through. A record
 * without a geometry is in no area.
 */
export function meetsArea(geometry: unknown, area: Area): boolean {
  if (geometry === null || typeof geometry !== "object") return false;
  return boxesOf(area).some((box) => geometryMeetsBox(geometry as Geometry, box));
}

/**
 * What the box around a geometry says of it: `within` when it lies in one box
 * of the area whole, `apart` when it meets none, else `unclear`. A geometry
 * split at the antimeridian has a box around the whole world and is unclear.
 */
export function boxStanding(
  bounds: Box | null,
  area: Area | undefined,
): "within" | "apart" | "unclear" {
  if (area === undefined) return "within";
  if (bounds === null) return "apart";
  const [w, s, e, n] = bounds;
  let apart = true;
  for (const [bw, bs, be, bn] of boxesOf(area)) {
    if (w >= bw && e <= be && s >= bs && n <= bn) return "within";
    if (w <= be && e >= bw && s <= bn && n >= bs) apart = false;
  }
  return apart ? "apart" : "unclear";
}
