import { type GeoJsonGeometry, haversineMeters } from "@openconditions/core";
import type { Effect } from "@openconditions/model";
import { decodeOpenLrBinary, type LrpPoint, type OpenLrLocation } from "@openconditions/openlr";
import {
  bearingDeg,
  bearingDelta,
  type LngLat,
  polylineLengthM,
  projectOntoPolyline,
} from "./bind/geo.js";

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

// Binary v3 rounds distances to 58.6 m intervals. Allow half an interval
// plus map precision, and 1% drift along longer sections on different maps.
const TOLERANCE_M = 40;
const position = (p: LrpPoint): LngLat => [p.longitude, p.latitude];

function alignsEndpoint(
  p: LrpPoint,
  offset: number,
  end: LngLat,
  next: LngLat,
  opposite: LngLat,
): boolean {
  const anchor = position(p);
  const distance = haversineMeters(anchor, end);
  // Offsets extend the reference beyond the work zone. The last bearing
  // looks back into the line. Never accept an equally plausible other end.
  const heading = distance >= 20 ? bearingDeg(anchor, end) : bearingDeg(end, next);
  return (
    Math.abs(distance - offset) <= TOLERANCE_M &&
    haversineMeters(anchor, opposite) > offset + TOLERANCE_M &&
    bearingDelta(heading, p.bearing) <= 45
  );
}

/** Corroborate an independently ordered source line. OpenLR offsets describe
 * the work zone, never the start of a shorter speed restriction. */
export function matchesTravelLine(binary: string, line: LngLat[]): boolean {
  // Bound the number of intermediate projections and reject permissive
  // base64 decoding, point references and non-v3 formats.
  if (binary.length > 256) return false;
  const bytes = Buffer.from(binary, "base64");
  if (bytes.length < 16 || bytes[0] !== 0x0b || bytes.toString("base64") !== binary) return false;
  // Two LRPs use 16 bytes, each intermediate LRP adds seven. The decoder
  // tolerates trailing bytes even if the last LRP declares no offsets.
  const trailing = (bytes.length - 16) % 7;
  const flags = bytes.at(-1 - trailing);
  if (
    flags === undefined ||
    (flags & 0x80) !== 0 ||
    trailing !== ((flags >> 6) & 1) + ((flags >> 5) & 1)
  )
    return false;
  let ref: OpenLrLocation;
  try {
    ref = decodeOpenLrBinary(binary);
  } catch {
    return false;
  }
  const { points, positiveOffset, negativeOffset } = ref;
  const first = points[0],
    last = points.at(-1);
  const a = line[0],
    b = line[1],
    y = line.at(-2),
    z = line.at(-1);
  if (
    !first ||
    !last ||
    !a ||
    !b ||
    !y ||
    !z ||
    !alignsEndpoint(first, positiveOffset, a, b, z) ||
    !alignsEndpoint(last, negativeOffset, z, y, a)
  )
    return false;
  const length = polylineLengthM(line);
  let expected = first.distanceToNext - positiveOffset;
  let previous = 0;
  for (const point of points.slice(1, -1)) {
    const projection = projectOntoPolyline(position(point), line);
    const along = projection.fraction * length;
    if (
      along <= previous ||
      along >= length ||
      projection.offsetM > TOLERANCE_M ||
      Math.abs(along - expected) > TOLERANCE_M + along * 0.01 ||
      bearingDelta(projection.bearing, point.bearing) > 45
    )
      return false;
    previous = along;
    expected += point.distanceToNext;
  }
  return Math.abs(expected - negativeOffset - length) <= TOLERANCE_M + length * 0.01;
}

export const PHASE_RESTRICTIONS_PATH = "announcements[0].roadWorkPhases[0].restrictions";

/** Only speeds whose source order was corroborated at ingest can be placed by a root binding. */
export function isDirectionalDigitrafficSpeed(record: Record<string, unknown>): boolean {
  const provenance = record["provenance"] as Record<string, unknown>;
  const location = record["location"] as Record<string, unknown>;
  const direction = location?.["direction"] as Record<string, unknown> | undefined;
  if (
    provenance?.["origin"] !== "feed" ||
    provenance["sourceId"] !== "fi-digitraffic-events" ||
    provenance["sourceFormat"] !== "digitraffic" ||
    record["kind"] !== "roadworks" ||
    typeof location?.["openlr"] !== "string" ||
    !location["openlr"] ||
    direction?.["basis"] !== "geometry" ||
    direction["value"] !== "positive"
  )
    return false;
  return (
    Array.isArray(record["effects"]) &&
    (record["effects"] as Effect[]).some(
      (e) =>
        e.kind === "speed_limit" &&
        e.normalization === "partial" &&
        e.source?.path === PHASE_RESTRICTIONS_PATH &&
        (e.source.tokens?.["direction"] === "pos" || e.source.tokens?.["direction"] === "neg"),
    )
  );
}
