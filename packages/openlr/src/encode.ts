import {
  BinaryEncoder,
  LocationReferencePoint,
  Offsets,
  RawLineLocationReference,
} from "openlr-js";
import type { LrpPoint } from "./decode.js";

// openlr-js does not re-export its FunctionalRoadClass / FormOfWay enums from
// its public entrypoint, so we recover the exact parameter types straight from
// the public `LocationReferencePoint.fromValues` signature instead of reaching
// into the library's build layout. Both are numeric enums at runtime, so the
// numeric FRC/FOW values we compute cast cleanly onto these param types.
type FromValuesParams = Parameters<typeof LocationReferencePoint.fromValues>;
type FrcParam = FromValuesParams[1];
type FowParam = FromValuesParams[2];

/** Hard cap on distance-to-next-point, per the OpenLR whitepaper v1.5 Rule 1. */
const MAX_DNP_METERS = 15_000;
/** Bearing is derived from the geometry roughly this far past (or before, for
 * the last LRP) each location reference point. */
const BEARING_SAMPLE_METERS = 20;
const EARTH_RADIUS_METERS = 6_371_000;

type LonLat = [number, number];

function toRadians(deg: number): number {
  return (deg * Math.PI) / 180;
}

function toDegrees(rad: number): number {
  return (rad * 180) / Math.PI;
}

/** Great-circle distance between two [lon, lat] points, in metres. */
function geodesicDistance(a: LonLat, b: LonLat): number {
  const [lon1, lat1] = a;
  const [lon2, lat2] = b;
  const dLat = toRadians(lat2 - lat1);
  const dLon = toRadians(lon2 - lon1);
  const sinDLat = Math.sin(dLat / 2);
  const sinDLon = Math.sin(dLon / 2);
  const h =
    sinDLat * sinDLat + Math.cos(toRadians(lat1)) * Math.cos(toRadians(lat2)) * sinDLon * sinDLon;
  return 2 * EARTH_RADIUS_METERS * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** Initial bearing (forward azimuth) from `a` to `b`, in degrees, 0-360 clockwise from north. */
function initialBearing(a: LonLat, b: LonLat): number {
  const [lon1, lat1] = a;
  const [lon2, lat2] = b;
  const phi1 = toRadians(lat1);
  const phi2 = toRadians(lat2);
  const dLon = toRadians(lon2 - lon1);
  const y = Math.sin(dLon) * Math.cos(phi2);
  const x = Math.cos(phi1) * Math.sin(phi2) - Math.sin(phi1) * Math.cos(phi2) * Math.cos(dLon);
  const theta = Math.atan2(y, x);
  return (toDegrees(theta) + 360) % 360;
}

function interpolate(a: LonLat, b: LonLat, t: number): LonLat {
  return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
}

interface DensePoint {
  point: LonLat;
  /** Cumulative geodesic distance along the (possibly-densified) polyline from its start, in metres. */
  cumDistance: number;
}

/**
 * Walks `coords` and returns a densified polyline plus the indices (into that
 * dense array) chosen as location reference points: always the two ends, plus
 * an interpolated intermediate point whenever the running distance since the
 * last LRP would otherwise exceed {@link MAX_DNP_METERS}. A single input edge
 * longer than the cap can produce several intermediate LRPs.
 */
function buildDensePolyline(coords: LonLat[]): { dense: DensePoint[]; lrpIndices: number[] } {
  const first = coords[0];
  if (first === undefined) {
    throw new Error("encodeOpenlrLine requires at least two coordinates");
  }
  const dense: DensePoint[] = [{ point: first, cumDistance: 0 }];
  const lrpIndices = [0];
  let distSinceLastLrp = 0;
  let cumDistance = 0;

  for (let i = 1; i < coords.length; i++) {
    const edgeStart = coords[i - 1];
    const edgeEnd = coords[i];
    if (edgeStart === undefined || edgeEnd === undefined) continue;
    const edgeLen = geodesicDistance(edgeStart, edgeEnd);
    let consumed = 0;

    while (edgeLen - consumed > 0 && distSinceLastLrp + (edgeLen - consumed) > MAX_DNP_METERS) {
      const neededOnEdge = MAX_DNP_METERS - distSinceLastLrp;
      const t = (consumed + neededOnEdge) / edgeLen;
      const splitPoint = interpolate(edgeStart, edgeEnd, t);
      cumDistance += neededOnEdge;
      dense.push({
        point: splitPoint,
        cumDistance,
      });
      lrpIndices.push(dense.length - 1);
      consumed += neededOnEdge;
      distSinceLastLrp = 0;
    }

    const remaining = edgeLen - consumed;
    cumDistance += remaining;
    dense.push({ point: edgeEnd, cumDistance });
    distSinceLastLrp += remaining;
  }

  const lastIndex = dense.length - 1;
  if (lrpIndices[lrpIndices.length - 1] !== lastIndex) {
    lrpIndices.push(lastIndex);
  }

  return { dense, lrpIndices };
}

/** Interpolated [lon, lat] at `targetDistance` metres along `dense` (clamped to its range). */
function pointAtCumDistance(dense: DensePoint[], targetDistance: number): LonLat {
  const last = dense[dense.length - 1];
  if (last === undefined) {
    throw new Error("dense polyline cannot be empty");
  }
  const total = last.cumDistance;
  const clamped = Math.max(0, Math.min(targetDistance, total));
  for (let i = 1; i < dense.length; i++) {
    const prev = dense[i - 1];
    const curr = dense[i];
    if (prev === undefined || curr === undefined) continue;
    if (clamped <= curr.cumDistance) {
      const span = curr.cumDistance - prev.cumDistance;
      const t = span > 0 ? (clamped - prev.cumDistance) / span : 0;
      return interpolate(prev.point, curr.point, t);
    }
  }
  return last.point;
}

/**
 * Bearing for the LRP at `lrpIndices[i]`: from the LRP to the point ~20 m
 * (BEARDIST) along the line its attributes describe (whitepaper v1.5 rev 2,
 * 5.2.4). Every LRP but the last describes the line leaving it, so its
 * bearing is the direction of travel. The last describes the line arriving
 * at it (5.4.2), and ~20 m along that line from the LRP lies behind it, so
 * its bearing points back against the direction of travel: TomTom's
 * reference encoder computes it `AGAINST_DIRECTION`, and the decoders
 * (`openlr-dereferencer`, which the resolver runs) compare it with the
 * reversed incoming line.
 */
function bearingAtLrp(dense: DensePoint[], lrpIndices: number[], i: number): number {
  const idx = lrpIndices[i];
  const lrp = idx === undefined ? undefined : dense[idx];
  if (lrp === undefined) {
    throw new Error(`OpenLR LRP index ${i} out of bounds`);
  }
  const cum = lrp.cumDistance;
  const isLast = i === lrpIndices.length - 1;

  if (!isLast) {
    const nextIdx = lrpIndices[i + 1];
    const nextLrp = nextIdx === undefined ? undefined : dense[nextIdx];
    if (nextLrp === undefined) {
      throw new Error(`OpenLR next LRP index ${i + 1} out of bounds`);
    }
    const sample = pointAtCumDistance(
      dense,
      Math.min(cum + BEARING_SAMPLE_METERS, nextLrp.cumDistance),
    );
    return initialBearing(lrp.point, sample);
  }

  const prevIdx = lrpIndices[i - 1];
  const prevLrp = prevIdx === undefined ? undefined : dense[prevIdx];
  if (prevLrp === undefined) {
    throw new Error(`OpenLR previous LRP index ${i - 1} out of bounds`);
  }
  const sample = pointAtCumDistance(
    dense,
    Math.max(cum - BEARING_SAMPLE_METERS, prevLrp.cumDistance),
  );
  return initialBearing(lrp.point, sample);
}

/** One location reference point to encode: the decoder's {@link LrpPoint} without what its position implies. */
export type OpenLrLrpInput = Omit<LrpPoint, "sequenceNumber" | "isLast">;

/** A line location to encode, offsets in metres as {@link decodeOpenLrBinary} returns them. */
export interface OpenLrLineInput {
  points: OpenLrLrpInput[];
  positiveOffset?: number;
  negativeOffset?: number;
}

// Binary v3 stores each delta in signed 16-bit units of 10⁻⁵ degrees.
// Match the writer's rounding before it silently truncates larger values.
function fitsRelativeCoordinate(delta: number): boolean {
  const units = Math.round(delta * 100_000);
  return units >= -32768 && units <= 32767;
}

/**
 * The physical layer: a line location's LRPs and offsets as OpenLR binary
 * version 3, base64-encoded. Coordinates, bearing sectors, DNP intervals and
 * offset buckets are packed by `openlr-js`, which writes TomTom's reference
 * encoder's vectors byte for byte. The last LRP carries no LFRCNP; an offset
 * longer than its LRP length fails, as it does in the reference encoder.
 */
export function encodeOpenLrBinary(location: OpenLrLineInput): string {
  const { points, positiveOffset = 0, negativeOffset = 0 } = location;
  if (points.length < 2) {
    throw new Error("an OpenLR line location needs at least two LRPs");
  }
  const lrps = points.map((p, i) => {
    const isLast = i === points.length - 1;
    if (!isLast && p.lfrcnp === null) {
      throw new Error(`OpenLR LRP ${i + 1} needs the lowest FRC to the next point`);
    }
    const previous = points[i - 1];
    if (
      previous &&
      (!fitsRelativeCoordinate(p.longitude - previous.longitude) ||
        !fitsRelativeCoordinate(p.latitude - previous.latitude))
    ) {
      throw new RangeError(
        `OpenLR LRP ${i + 1} relative coordinates exceed the signed 16-bit range`,
      );
    }
    return LocationReferencePoint.fromValues(
      i + 1,
      p.frc as FrcParam,
      p.fow as FowParam,
      p.longitude,
      p.latitude,
      p.bearing,
      isLast ? 0 : p.distanceToNext,
      isLast ? null : (p.lfrcnp as FrcParam),
      isLast,
    );
  });

  const raw = RawLineLocationReference.fromLineValues(
    "openconditions",
    lrps,
    Offsets.fromValues(positiveOffset, negativeOffset),
  );
  const locationReference = new BinaryEncoder().encodeDataFromRLR(raw);

  if (!locationReference.isValid()) {
    throw new Error(
      `OpenLR encode failed (return code ${locationReference.getReturnCode() ?? "null"})`,
    );
  }

  const data = locationReference.getLocationReferenceData();
  if (data === null) {
    throw new Error("OpenLR encode produced no binary data");
  }

  return data.toString("base64");
}

export interface EncodeOpenlrLineInput {
  /** Ordered geometry vertices as [lon, lat] pairs (WGS84), at least two. */
  coords: LonLat[];
  /** Functional Road Class, 0 (highest) to 7 (lowest), per the OpenLR spec. */
  frc: number;
  /** Form of Way per the OpenLR enum (0 undefined .. 7 other). */
  fow: number;
}

/**
 * Encode a line geometry + road attributes into an OpenLR base64 line
 * location descriptor.
 *
 * This is the minimal "logical layer" described in the OpenLR whitepaper: LRPs
 * are placed at the geometry's two ends plus an intermediate point whenever
 * the distance to the next LRP would otherwise exceed the 15,000 m cap (Rule
 * 1). FRC/FOW are constant for the whole line (a segment is always one way
 * with one classification); bearing is sampled from the first ~20 m of
 * geometry after each LRP, and for the last one back along the ~20 m arriving
 * into it ({@link bearingAtLrp}); DNP is the geodesic length of geometry to
 * the next LRP. The binary packing is {@link encodeOpenLrBinary} (physical
 * layer).
 *
 * Known limitation: a spec-complete encoder additionally validates that the
 * shortest path between consecutive LRPs actually reproduces the input
 * geometry, inserting extra "deviation" LRPs where a decoder's shortest-path
 * search would otherwise shortcut across dense parallel roads. That requires
 * a router and is deliberately not implemented here — for motorway/trunk/
 * primary segments under 15 km (the road_segment spine's usual case) a
 * shortcut is rare. If it becomes a problem in practice, the escape hatches
 * are (a) shrink {@link MAX_DNP_METERS} to force more intermediate LRPs, or
 * (b) shell out to a shortest-path-validating reference encoder.
 */
export function encodeOpenlrLine(input: EncodeOpenlrLineInput): string {
  const { coords, frc, fow } = input;
  if (coords.length < 2) {
    throw new Error("encodeOpenlrLine requires at least two coordinates");
  }

  const { dense, lrpIndices } = buildDensePolyline(coords);

  const points = lrpIndices.map((idx, i) => {
    const lrp = dense[idx];
    if (lrp === undefined) {
      throw new Error(`OpenLR LRP index ${idx} out of bounds`);
    }
    const isLast = i === lrpIndices.length - 1;
    const [longitude, latitude] = lrp.point;
    let distanceToNext = 0;
    if (!isLast) {
      const nextIdx = lrpIndices[i + 1];
      const nextLrp = nextIdx === undefined ? undefined : dense[nextIdx];
      if (nextLrp === undefined) {
        throw new Error(`OpenLR next LRP index ${i + 1} out of bounds`);
      }
      distanceToNext = nextLrp.cumDistance - lrp.cumDistance;
    }
    return {
      longitude,
      latitude,
      frc,
      fow,
      bearing: bearingAtLrp(dense, lrpIndices, i),
      distanceToNext,
      lfrcnp: isLast ? null : frc,
    };
  });

  return encodeOpenLrBinary({ points });
}
