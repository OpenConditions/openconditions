import { haversineMeters } from "@openconditions/core";
import { type LngLat, polylineLengthM } from "@openconditions/road-network";

/** Compare the two walks at every vertex, in order. Interpolating by distance
 * keeps this linear in the number of vertices even on long motorway works. */
function deviation(a: LngLat[], b: LngLat[], scale: number): number {
  let worst = 0;
  let distance = 0;
  let start = 0;
  let j = 1;
  for (const [i, vertex] of a.entries()) {
    const previous = a[i - 1];
    if (previous) distance += haversineMeters(previous, vertex) * scale;
    while (j < b.length) {
      const p = b[j - 1];
      const q = b[j];
      if (!p || !q) return Infinity;
      const length = haversineMeters(p, q);
      if (!(length > 0)) return Infinity;
      if (distance > start + length && j < b.length - 1) {
        start += length;
        j++;
        continue;
      }
      const t = Math.min(1, (distance - start) / length);
      const point: LngLat = [p[0] + t * (q[0] - p[0]), p[1] + t * (q[1] - p[1])];
      worst = Math.max(worst, haversineMeters(vertex, point));
      break;
    }
  }
  return worst;
}

/** Compare both sets of vertices so a shortcut cannot hide a bend or a detour. */
export function pathOffsetM(
  a: LngLat[],
  b: LngLat[],
  lengthA = polylineLengthM(a),
  lengthB = polylineLengthM(b),
): number {
  if (!(lengthA > 0 && lengthB > 0)) return Infinity;
  return Math.max(deviation(a, b, lengthB / lengthA), deviation(b, a, lengthA / lengthB));
}
