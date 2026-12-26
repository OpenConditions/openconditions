import { bboxOf, type LngLat } from "./geo.js";
import type { SpineSegment } from "./types.js";

/** Grid cell edge, in degrees. */
const CELL_DEG = 0.01;
/**
 * Fewest metres a degree of latitude spans, rounded down; a degree of
 * longitude spans this times the cosine of its latitude.
 */
const MIN_METRES_PER_DEGREE = 110_000;
const MAX_GRID_LAT = 89.9;

function cellKey(ix: number, iy: number): number {
  return (ix + 20_000) * 40_000 + (iy + 20_000);
}

/**
 * The segments of a subgraph by grid cell, so a point is tested only against
 * the segments that could lie within `reachM` of it rather than against all of
 * them. Each segment is filed under every cell its bounding box, widened by
 * `reachM` with room to spare, touches: a segment within reach of a point is
 * always among those `near` returns. Every list keeps the subgraph's order.
 */
export class SegmentGrid {
  private readonly cells = new Map<number, SpineSegment[]>();
  private readonly bounds?: Map<SpineSegment, [number, number, number, number]>;

  constructor(segments: readonly SpineSegment[], reachM: number, keepBounds = false) {
    // At a metre or more the padding leaves at least a centimetre for rounding.
    // Keep the original scans for smaller radii and for point/endpoint queries.
    if (keepBounds && reachM >= 1 && Number.isFinite(reachM)) this.bounds = new Map();
    for (const s of segments) {
      if (s.coords.length === 0) continue;
      const [w, south, e, north] = bboxOf(s.coords);
      const dLat = reachM / MIN_METRES_PER_DEGREE;
      const maxLat = Math.min(MAX_GRID_LAT, Math.max(Math.abs(south), Math.abs(north)) + dLat);
      const dLng = reachM / (0.9 * MIN_METRES_PER_DEGREE * Math.cos((maxLat * Math.PI) / 180));
      // At the polar cap the clamped latitude can underestimate the longitude reach.
      if (maxLat < MAX_GRID_LAT)
        this.bounds?.set(s, [w - dLng, south - dLat, e + dLng, north + dLat]);
      const x0 = Math.floor((w - dLng) / CELL_DEG);
      const x1 = Math.floor((e + dLng) / CELL_DEG);
      const y0 = Math.floor((south - dLat) / CELL_DEG);
      const y1 = Math.floor((north + dLat) / CELL_DEG);
      for (let ix = x0; ix <= x1; ix++) {
        for (let iy = y0; iy <= y1; iy++) {
          const key = cellKey(ix, iy);
          const cell = this.cells.get(key);
          if (cell) cell.push(s);
          else this.cells.set(key, [s]);
        }
      }
    }
  }

  /**
   * A projection interpolates between vertices, so it lies inside their box.
   * Distance is at least 110,000 m per degree of latitude difference. Within
   * reach, both latitudes are therefore bounded in magnitude by maxLat.
   * For longitude gaps up to 90°, sin(x) >= 0.9 x for the half-gap in radians.
   * The haversine formula then gives a lower bound of
   * 0.9 × 110,000 × cos(maxLat) metres per degree of longitude difference.
   * Use the exact projection for larger raw gaps, including dateline wrap.
   */
  mayReach(p: LngLat, s: SpineSegment): boolean {
    const b = this.bounds?.get(s);
    if (!b) return true;
    const [west, south, east, north] = b;
    if (p[0] - west > 90 || east - p[0] > 90) return true;
    return p[0] >= west && p[0] <= east && p[1] >= south && p[1] <= north;
  }

  /** Every segment that could lie within reach of `p`, in subgraph order. */
  near(p: LngLat): readonly SpineSegment[] {
    return this.cells.get(cellKey(Math.floor(p[0] / CELL_DEG), Math.floor(p[1] / CELL_DEG))) ?? [];
  }
}
