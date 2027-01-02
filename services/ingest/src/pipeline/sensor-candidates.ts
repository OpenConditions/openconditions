import { haversineMeters, orderedLine } from "@openconditions/core";
import {
  BIND_DEFAULTS,
  bearingDeg,
  bearingDelta,
  type LngLat,
  normalizeRefs,
  polylineLengthM,
  projectOntoPolyline,
  refScore,
  SegmentGraph,
  type SpineSegment,
  type StatedDirection,
  travelDirectionOf,
} from "@openconditions/road-network";
import { pathOffsetM } from "../path-offset.js";

export interface SensorLocation {
  geometry: { type: string; coordinates: unknown };
  direction?: StatedDirection;
  roads?: { ref?: string; carriageway?: string }[];
}

export interface SensorMatch {
  segment_id: string;
  /** ST_LineSubstring fractions on the directed graph geometry. Equal for counters. */
  from_fraction: number;
  to_fraction: number;
  offset_m: number;
  bearing_deg: number;
}

export interface Candidate {
  matches: SensorMatch[];
  distance: number;
  /** Length of the clipped road path in metres. Zero for a point. */
  pathLengthM: number;
}

// A few metres between plausible carriageways are within normal positioning
// error. Sorting on a segment id here would give a direction to an unsigned site.
const MARGIN_M = 5;
const MAX_TURN_DEG = 45;
export const MAX_CANDIDATES = 128;

function compatible(roads: SensorLocation["roads"], segment: SpineSegment): boolean {
  if (!roads?.length) return true;
  const requireRef = roads.some((r) => r.ref);
  const requireCarriageway = roads.some((r) => r.carriageway);
  return roads.some(({ ref, carriageway }) => {
    if ((requireRef && !ref) || (requireCarriageway && !carriageway)) return false;
    const refs = normalizeRefs([ref]);
    if (refs.length && refScore(refs, segment.ref) !== 1) return false;
    const link = segment.highway.endsWith("_link");
    switch (carriageway) {
      case undefined:
        return true;
      case "main":
        return !link && segment.highway !== "service";
      case "service":
        return segment.highway === "service";
      case "entry":
      case "exit":
      case "connector":
      case "ramp":
        return link;
      default:
        return false;
    }
  });
}

type Failure =
  | "no_nearby_road"
  | "search_limit"
  | "direction"
  | "road_reference"
  | "carriageway"
  | "geometry"
  | "no_continuous_path"
  | "ambiguous";

type MatchResult =
  | { matches: SensorMatch[]; pathLengthM: number; reason: null; sharedPath?: true }
  | { matches: []; reason: Failure };

function rejected(reason: Failure): MatchResult {
  return { matches: [], reason };
}

function unique(candidates: Candidate[], empty: Failure): MatchResult {
  candidates.sort((a, b) => a.distance - b.distance);
  const [best, other] = candidates;
  if (!best) return rejected(empty);
  if (other && other.distance - best.distance <= MARGIN_M) return rejected("ambiguous");
  return { matches: best.matches, pathLengthM: best.pathLengthM, reason: null };
}

// Projection.fraction is weighted in metres. PostGIS clips a 4326 geometry
// in coordinate space, which differs on bends, especially at high latitudes.
// Use the known leg rather than re-projecting onto a possibly looping way.
function lineFraction(coords: LngLat[], hit: ReturnType<typeof projectOntoPolyline>): number {
  let total = 0;
  let along = 0;
  for (let i = 1; i < coords.length; i++) {
    const a = coords[i - 1],
      b = coords[i];
    if (!a || !b) continue;
    if (i - 1 === hit.segmentIndex)
      along = total + Math.hypot(hit.point[0] - a[0], hit.point[1] - a[1]);
    total += Math.hypot(b[0] - a[0], b[1] - a[1]);
  }
  return Math.min(1, along / total);
}

function pointCandidates(
  point: LngLat,
  segments: SpineSegment[],
  heading: number | undefined,
  radius: number,
): Candidate[] {
  const result: Candidate[] = [];
  for (const segment of segments) {
    const hit = projectOntoPolyline(point, segment.coords);
    const { offsetM, bearing } = hit;
    if (
      offsetM > radius ||
      (heading !== undefined && bearingDelta(heading, bearing) > MAX_TURN_DEG)
    )
      continue;
    const position = lineFraction(segment.coords, hit);
    if (!Number.isFinite(position)) continue;
    result.push({
      distance: offsetM,
      pathLengthM: 0,
      matches: [
        {
          segment_id: segment.segmentId,
          from_fraction: position,
          to_fraction: position,
          offset_m: offsetM,
          bearing_deg: bearing,
        },
      ],
    });
  }
  return result;
}

interface Span {
  segment: SpineSegment;
  coords: LngLat[];
  start: number;
  end: number;
}

/** Check the local tangent too. A short connecting street can fit inside
 * the distance tolerance of a long link while carrying cross traffic. */
function representative(
  { segment, coords, start, end }: Span,
  line: LngLat[],
): SensorMatch | undefined {
  if (!(start < end)) return undefined;
  let remaining = polylineLengthM(coords) / 2;
  for (let i = 1; i < coords.length; i++) {
    const a = coords[i - 1],
      b = coords[i];
    if (!a || !b) continue;
    const length = haversineMeters(a, b);
    if (remaining <= length && length > 0) {
      const t = remaining / length;
      const mid: LngLat = [a[0] + t * (b[0] - a[0]), a[1] + t * (b[1] - a[1])];
      const site = projectOntoPolyline(mid, line);
      const bearing = bearingDeg(a, b);
      if (bearingDelta(site.bearing, bearing) > MAX_TURN_DEG) return undefined;
      return {
        segment_id: segment.segmentId,
        from_fraction: start,
        to_fraction: end,
        offset_m: site.offsetM,
        bearing_deg: bearing,
      };
    }
    remaining -= length;
  }
  return undefined;
}

/** Follow only connected edges that advance along the site. Check both the
 * source and the clipped graph walk at every vertex before accepting any edge. */
function lineCandidates(
  line: LngLat[],
  segments: SpineSegment[],
  radius: number,
): Candidate[] | undefined {
  const start = line[0],
    end = line.at(-1);
  if (!start || !end) return [];
  const length = polylineLengthM(line);
  const graph = new SegmentGraph(segments);
  const candidates: Candidate[] = [];
  let budget = 512;
  const visit = (segment: SpineSegment, previous: Span[], progress: number): void => {
    if (--budget < 0) return;
    const coords = segment.coords;
    const first = coords[0],
      last = coords.at(-1);
    if (!first || !last) return;
    const from = previous.length ? undefined : projectOntoPolyline(start, coords);
    if (from && (from.offsetM > radius || from.fraction >= 1)) return;
    const begin = from?.point ?? first;
    const a = from?.fraction ?? 0;
    const startFraction = from ? lineFraction(coords, from) : 0;
    const to = projectOntoPolyline(end, coords);
    if (to.offsetM <= radius && to.fraction > a) {
      const clipped = [
        begin,
        ...coords.slice((from?.segmentIndex ?? 0) + 1, to.segmentIndex + 1),
        to.point,
      ];
      const spans = [
        ...previous,
        { segment, coords: clipped, start: startFraction, end: lineFraction(coords, to) },
      ];
      const path = orderedLine({
        type: "MultiLineString",
        coordinates: spans.map((s) => s.coords),
      });
      if (path) {
        const pathLength = polylineLengthM(path);
        const distance = pathOffsetM(line, path, length, pathLength);
        if (
          distance <= radius &&
          Math.abs(length - pathLength) <= Math.min(radius, length * 0.1) + length * 0.01 &&
          bearingDelta(
            bearingDeg(start, end),
            bearingDeg(spans[0]?.coords[0] ?? begin, to.point),
          ) <= MAX_TURN_DEG
        ) {
          const matches = spans.map((s) => representative(s, line));
          if (matches.every((m) => m !== undefined))
            candidates.push({ distance, matches, pathLengthM: pathLength });
        }
      }
    }
    const node = projectOntoPolyline(last, line);
    if (node.offsetM > radius || node.fraction <= progress || node.fraction >= 1) return;
    const span = {
      segment,
      coords: [begin, ...coords.slice((from?.segmentIndex ?? 0) + 1)],
      start: startFraction,
      end: 1,
    };
    const next = [...previous, span];
    for (const successor of graph.successors(segment.segmentId)) {
      if (!next.some((s) => s.segment.wayId === successor.wayId))
        visit(successor, next, node.fraction);
    }
  };
  for (const segment of segments) visit(segment, [], 0);
  // Never pick a winner from a partially searched interchange.
  return budget < 0 ? undefined : candidates;
}

export function matchSite(
  site: SensorLocation,
  nearby: SpineSegment[],
  radius: number,
  /** Only a route with independent length evidence can resolve a line tie. */
  resolveTie?: (paths: Candidate[]) => Candidate | undefined,
): MatchResult {
  if (!nearby.length) return rejected("no_nearby_road");
  if (nearby.length > MAX_CANDIDATES) return rejected("search_limit");
  if (site.direction?.value === "both") return rejected("direction");
  const travel = travelDirectionOf(site.direction);
  // A positive chainage or an Alert-C sign has no relationship to OSM way order.
  if ((site.direction && !travel) || travel?.kind === "one" || travel?.kind === "unplaced")
    return rejected("direction");
  const segments = nearby.filter(
    (s) => compatible(site.roads, s) && s.coords.length >= 2 && s.lengthM > 0,
  );
  if (!segments.length) {
    const valid = nearby.filter((s) => s.coords.length >= 2 && s.lengthM > 0);
    if (!valid.length) return rejected("geometry");
    const refs = site.roads?.map(({ ref }) => ({ ref }));
    return rejected(valid.some((s) => compatible(refs, s)) ? "carriageway" : "road_reference");
  }
  const heading = travel?.kind === "heading" ? travel.bearingDeg : undefined;
  if (site.geometry.type === "Point") {
    if (travel && heading === undefined) return rejected("direction");
    const point = site.geometry.coordinates as LngLat;
    const candidates = pointCandidates(point, segments, heading, radius);
    if (
      !candidates.length &&
      heading !== undefined &&
      pointCandidates(point, segments, undefined, radius).length
    )
      return rejected("direction");
    return unique(candidates, "geometry");
  }
  const line = orderedLine(site.geometry);
  const first = line?.[0],
    last = line?.at(-1);
  if (!line || !first || !last || haversineMeters(first, last) < BIND_DEFAULTS.minBearingLengthM)
    return rejected("geometry");
  const candidates: Candidate[] = [];
  let searched = false;
  const reversed = new Set<Candidate>();
  // Digitisation order is evidence of travel only for an explicit geometry axis.
  for (const reverse of [false, true]) {
    if (reverse ? travel?.kind === "along" : travel?.kind === "against") continue;
    const oriented = reverse ? line.slice().reverse() : line;
    if (
      heading !== undefined &&
      bearingDelta(heading, reverse ? bearingDeg(last, first) : bearingDeg(first, last)) >
        MAX_TURN_DEG
    )
      continue;
    searched = true;
    const paths = lineCandidates(oriented, segments, radius);
    if (!paths) return rejected("search_limit");
    if (reverse && resolveTie) for (const path of paths) reversed.add(path);
    candidates.push(...paths);
  }
  const result = unique(candidates, searched ? "no_continuous_path" : "direction");
  if (result.reason !== "ambiguous" || !resolveTie) return result;
  // unique sorted the complete search by offset. Every path within the
  // margin has a veto, including paths found in the opposite direction.
  const best = candidates[0];
  if (!best) return result;
  const tied = candidates.filter((path) => path.distance - best.distance <= MARGIN_M);
  if (tied.some((path) => reversed.has(path))) return result;
  const shared = resolveTie(tied);
  return shared
    ? { matches: shared.matches, pathLengthM: shared.pathLengthM, reason: null, sharedPath: true }
    : result;
}
