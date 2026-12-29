import type { GeoJsonGeometry } from "@openconditions/core";

/**
 * Digitraffic can send consecutive road sections in arbitrary order. A unique
 * start and a single successor at every exact joint let us sort the parts
 * without reversing any of them. The caller still checks the entire path
 * for repeated vertices and degenerate parts before adopting this order.
 */
export function orderWorkSections(geometry: GeoJsonGeometry): GeoJsonGeometry {
  if (geometry.type !== "MultiLineString" || geometry.coordinates.length < 2) return geometry;
  const starts = new Map<string, { part: number[][]; to: string }>();
  const ends = new Set<string>();
  for (const part of geometry.coordinates) {
    const from = part[0]?.join(",");
    const to = part.at(-1)?.join(",");
    if (!from || !to || starts.has(from) || ends.has(to)) return geometry;
    starts.set(from, { part, to });
    ends.add(to);
  }
  const [first, second] = [...starts.keys()].filter((key) => !ends.has(key));
  if (!first || second) return geometry;
  const coordinates: number[][][] = [];
  let key = first;
  while (starts.size) {
    const section = starts.get(key);
    if (!section) return geometry;
    coordinates.push(section.part);
    starts.delete(key);
    key = section.to;
  }
  return { ...geometry, coordinates };
}

/**
 * Some Finnish phases include a standalone OpenLR v3 geographic coordinate
 * thousands of kilometres from the road. Only identify this exact binary
 * format (header 0x23 and two signed 24-bit coordinates). The generous
 * envelope is a rejection check, never a way to confirm a road or direction.
 */
export function outsideFinlandPoint(value: unknown): boolean {
  if (typeof value !== "string" || value.length !== 12) return false;
  const bytes = Buffer.from(value, "base64");
  if (bytes.length !== 7 || bytes[0] !== 0x23 || bytes.toString("base64") !== value) return false;
  const degree = (offset: number) => {
    const n = bytes.readIntBE(offset, 3);
    return ((n - Math.sign(n) * 0.5) * 360) / 2 ** 24;
  };
  const lon = degree(1);
  const lat = degree(4);
  return Math.abs(lat) <= 90 && (lon < 18 || lon > 33 || lat < 59 || lat > 71);
}
