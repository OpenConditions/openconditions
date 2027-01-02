import { routingEvidenceReasons } from "@openconditions/core";
import { isInEffectAt } from "@openconditions/model";
import { densify, polylineLengthM } from "@openconditions/road-network";
import { closesRoad, type SegmentConditionJson } from "./segment-conditions.js";

/**
 * Valhalla route-request exclusion geometry, ready to merge into a Valhalla
 * turn-by-turn `/route` request body. Per the Valhalla API:
 *  - `exclude_locations` — a top-level array of `{lat, lon}` points; each is
 *    mapped to the nearest road, which is then excluded from path finding.
 *  - `exclude_polygons` — retained as an empty array. Directed spans
 *    provide line geometry only.
 */
export interface ValhallaExclusions {
  exclude_locations: Array<{ lon: number; lat: number }>;
  exclude_polygons: Array<Array<[number, number]>>;
}

export interface ValhallaExclusionOptions {
  /** Max spacing (metres) between points sampled along a linear closure, so even
   * a sparsely-digitised closed segment is blocked edge to edge. Must be finite and positive.
   * Sampling requests above one million intermediate points per line throw. Default 45. */
  maxSpacingMeters?: number;
  /** Cap on points contributed to `exclude_locations` per linear closure (a long
   * line is evenly downsampled to this), bounding the payload. Default 200. */
  maxPointsPerClosure?: number;
  /**
   * Hard cap on the TOTAL number of `exclude_locations` across every closure
   * in the response. Valhalla rejects more than 50 outright (HTTP 400,
   * "Exceeded max avoid locations: 50"), which would fail the whole route, so
   * we stay safely below that ceiling. Every closure gets one point before any
   * gets a second. Default 45.
   */
  maxTotalPoints?: number;
  /**
   * Wall-clock instant the feed is "active at": only events in effect at this
   * instant contribute, so planned-but-not-started closures don't block routing
   * early and a recurring closure only blocks inside one of its schedule's
   * occurrences. Default the current time — pass an explicit value for
   * deterministic tests/replays.
   */
  activeAt?: Date;
  /** Present-time authority check, distinct from a future route's activeAt. */
  evaluatedAt?: Date;
}

const DEFAULT_MAX_SPACING_M = 45;
const DEFAULT_MAX_POINTS = 200;
const DEFAULT_MAX_TOTAL_POINTS = 45;

/**
 * Points along a polyline at <= `maxSpacing` metres apart, its middle and its
 * ends among them, evenly downsampled to `cap` if that yields too many.
 */
function sampleLine(
  coords: [number, number][],
  maxSpacing: number,
  cap: number,
): [number, number][] {
  const length = polylineLengthM(coords);
  if (!(length > 0)) return coords.slice(0, 1);
  // Each edge adds at most its length / spacing plus one (rounded up).
  // Bound allocation before densifying, even when the output cap is small.
  const estimated = coords.length + length / maxSpacing;
  if (!Number.isFinite(estimated) || estimated > 1_000_000)
    throw new RangeError("Closure sampling exceeds the intermediate point limit");
  const out = densify(coords, Math.min(maxSpacing, length / 2));
  if (out.length <= cap) return out;
  // Evenly, and the far end even if the stride would skip it.
  const stride = out.length / cap;
  return Array.from(
    { length: cap },
    (_, i) => out[i === cap - 1 ? out.length - 1 : Math.floor(i * stride)] as [number, number],
  );
}

/** `points` with the middle one first and then the middles between those already given. */
function* middleFirst<T>(points: readonly T[]): Generator<T> {
  const spans: [number, number][] = [[0, points.length - 1]];
  for (const [from, to] of spans) {
    if (from > to) continue;
    const middle = (from + to) >> 1;
    yield points[middle] as T;
    spans.push([from, middle - 1], [middle + 1, to]);
  }
}

/** One of each in turn, until all are spent. */
function* inTurn<T>(sequences: readonly Iterator<T>[]): Generator<T> {
  for (let left = [...sequences]; left.length > 0; ) {
    const going: Iterator<T>[] = [];
    for (const sequence of left) {
      const next = sequence.next();
      if (next.done) continue;
      yield next.value;
      going.push(sequence);
    }
    left = going;
  }
}

const CAR_CLASSES: ReadonlySet<string> = new Set(["car", "motor_vehicle"]);

/**
 * Whether an exception could spare an ordinary car: it names cars, or names
 * no class and selects by what a vehicle is (weight, fuel, occupancy), which
 * a car may meet. An exception by usage alone (emergency services, residents,
 * deliveries) excepts a purpose, not cars, so through traffic stays closed.
 * That includes local access: an exclusion cannot know where a request starts
 * or ends, so a consumer that routes to an address on such a road must relax
 * it itself near its endpoints.
 */
function sparesCars(s: Record<string, unknown>): boolean {
  if (typeof s["class"] === "string") return CAR_CLASSES.has(s["class"]);
  return Object.keys(s).some((key) => key !== "usage" && key !== "raw");
}

/**
 * Whether an effect applies to every car: all vehicles, or a class list
 * naming cars without any further condition, and no exception that could
 * spare a car. A selector that narrows cars (by weight, fuel, usage) does not
 * count. The OpenMapX live-traffic writer decides the same.
 */
function appliesToCars(a: SegmentConditionJson["effect"]["applicability"]): boolean {
  const plainCar = (s: Record<string, unknown>) =>
    typeof s["class"] === "string" &&
    CAR_CLASSES.has(s["class"]) &&
    Object.keys(s).every((key) => key === "class" || key === "raw");
  if (a.except?.some((s) => sparesCars(s))) return false;
  if (a.kind === "all") return true;
  return a.kind === "classes" && (a.include ?? []).some(plainCar);
}

/** What a route request takes of the conditions, and what it does not hold. */
export interface SegmentExclusions extends ValhallaExclusions {
  speed_caps: SegmentSpeedCap[];
  /** The ids of closures left without a point, for want of room in the request: a route may use them. */
  omitted_closures: string[];
}

/** A routed speed limit on one directed span, for a consumer that caps edge speeds. */
export interface SegmentSpeedCap {
  way_id: number;
  dir: "f" | "b";
  start_fraction: number;
  end_fraction: number;
  limit_kph: number;
}

/**
 * Valhalla exclusions from the already-gated segment contract: closure
 * effects that apply to cars, plus the speed limits that do as caps.
 * Coordinate avoidance cannot preserve direction or a partial span, so only
 * full-way, bidirectional closures are excluded; speed caps keep their spans.
 * A closure that finds no room among the points is named, not passed over.
 */
export function segmentConditionsToExclusions(
  conditions: SegmentConditionJson[],
  opts: ValhallaExclusionOptions = {},
): SegmentExclusions {
  const maxSpacing = opts.maxSpacingMeters ?? DEFAULT_MAX_SPACING_M;
  if (!Number.isFinite(maxSpacing) || maxSpacing <= 0)
    throw new RangeError("maxSpacingMeters must be finite and positive");
  const cap = opts.maxPointsPerClosure ?? DEFAULT_MAX_POINTS;
  const maxTotal = opts.maxTotalPoints ?? DEFAULT_MAX_TOTAL_POINTS;
  const activeAt = opts.activeAt ?? new Date();
  const evaluatedAt = opts.evaluatedAt ?? activeAt;
  const speedCaps: SegmentSpeedCap[] = [];
  const closures: { id: string; points: Iterator<[number, number]> }[] = [];
  for (const condition of conditions) {
    const evidence = condition.routing_evidence;
    const effect = condition.effect;
    if (routingEvidenceReasons(evidence, evaluatedAt).length > 0) continue;
    if (!appliesToCars(effect.applicability)) continue;
    if (!isInEffectAt({ validFrom: evidence.valid_from, validTo: evidence.valid_to }, activeAt)) {
      continue;
    }
    if (effect.kind === "speed_limit" && effect.advisory !== true) {
      for (const span of condition.segments) {
        speedCaps.push({
          way_id: span.way_id,
          dir: span.dir,
          start_fraction: span.start_fraction,
          end_fraction: span.end_fraction,
          limit_kph: effect.limit.value,
        });
      }
      continue;
    }
    if (!closesRoad(effect) || evidence.direction_mode !== "both") continue;
    if (evidence.segments.some((span) => span.from_fraction !== 0 || span.to_fraction !== 1)) {
      continue;
    }
    // The evidence labels the aggregate. A path can change way direction
    // without covering the opposite direction of any individual way.
    const forward = new Set<number>();
    const reverse = new Set<number>();
    for (const span of condition.segments) {
      if (span.start_fraction !== 0 || span.end_fraction !== 1) continue;
      (span.dir === "f" ? forward : reverse).add(span.way_id);
    }
    // A point closes its edge both ways, so one line of each way is enough.
    const lines: Iterator<[number, number]>[] = [];
    for (const span of condition.segments) {
      if (span.dir !== "f" || !forward.has(span.way_id) || !reverse.has(span.way_id)) continue;
      if (
        span.geometry?.type !== "LineString" ||
        span.start_fraction !== 0 ||
        span.end_fraction !== 1
      )
        continue;
      const line = span.geometry.coordinates as [number, number][];
      lines.push(middleFirst(sampleLine(line, maxSpacing, cap)));
    }
    if (lines.length > 0) closures.push({ id: condition.id, points: inTurn(lines) });
  }
  // The middle of a road first: its end is another road's as well.
  const locations: ValhallaExclusions["exclude_locations"] = [];
  for (const [lon, lat] of inTurn(closures.map((c) => c.points))) {
    if (locations.length === maxTotal) break;
    locations.push({ lon, lat });
  }
  return {
    exclude_locations: locations,
    exclude_polygons: [],
    speed_caps: speedCaps,
    omitted_closures: closures.slice(maxTotal).map((c) => c.id),
  };
}

/** One directed segment's fused speed, ready to render as a `speed.csv` row. */
export interface SegmentSpeedCsvRow {
  fromFraction: number;
  toFraction: number;
  /** Internal numbers are replaced with response-local ordinals before serialization. */
  speedSites?: string[] | null;
  speedSource?: string | null;
  refreshedAt?: Date;
  /** Earliest deadline of this interval and its publication. */
  validUntil?: Date | null;
  shape: [number, number][] | null;
  wayId: string | number;
  dir: string;
  currentKph: number | null;
  freeFlowKph: number | null;
  los: string;
}

/** No prefix of an over-budget routing document is a valid replacement. */
export class RoutingExportLimit extends Error {}

const SPEED_HEADER = "way_id,dir,current_kph,free_flow_kph,los,from_fraction,to_fraction,shape";
const SPEED_CSV_MAX_BYTES = 32 * 1024 * 1024;

/** Accumulate one complete CSV within the OpenMapX reader's byte and path limits. */
export class SegmentSpeedCsv {
  private readonly measured: string[];
  private readonly derived: string[] = [];
  private readonly stations = new Map<string, number>();
  private pointsLeft = 350_000;

  constructor(
    private readonly columns: "plain" | "sites" | "deadlines",
    private bytesLeft = SPEED_CSV_MAX_BYTES,
  ) {
    const suffix =
      columns === "deadlines"
        ? ",valid_until_ms,speed_sites"
        : columns === "sites"
          ? ",speed_sites"
          : "";
    const header = SPEED_HEADER + suffix;
    this.charge(Buffer.byteLength(header));
    this.measured = [header];
  }

  private charge(bytes: number) {
    this.bytesLeft -= bytes;
    if (this.bytesLeft < 0) throw new RoutingExportLimit("speed CSV exceeds the router byte limit");
  }

  add(row: SegmentSpeedCsvRow & { derived?: boolean }): void {
    const { fromFraction: from, toFraction: to } = row;
    let shape = "";
    if (from !== 0 || to !== 1) {
      const points = row.shape;
      if (
        !(0 <= from && from < to && to <= 1) ||
        !points ||
        points.length < 2 ||
        points.length > 2048 ||
        points.length > this.pointsLeft
      )
        throw new RoutingExportLimit("speed path is outside the router geometry limits");
      this.pointsLeft -= points.length;
      shape = points.map(([lon, lat]) => `${lon} ${lat}`).join(";");
    }
    const fields = [row.wayId, row.dir, row.currentKph, row.freeFlowKph, row.los, from, to, shape];
    if (this.columns !== "plain") {
      if (this.columns === "deadlines") fields.push(row.validUntil?.getTime() ?? "");
      const { speedSource, speedSites, refreshedAt } = row;
      let sites = "";
      if (
        speedSource &&
        /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(speedSource) &&
        speedSites?.length &&
        refreshedAt
      ) {
        const ordinals = speedSites.map((id) => {
          const ordinal = this.stations.get(id) ?? this.stations.size + 1;
          this.stations.set(id, ordinal);
          return ordinal;
        });
        sites = `${speedSource}:${refreshedAt.getTime()}:${ordinals.join(";")}`;
      }
      fields.push(sites);
    }
    const line = fields.join(",");
    this.charge(1 + Buffer.byteLength(line));
    (row.derived ? this.derived : this.measured).push(line);
  }

  finish(): string {
    return this.measured.concat(this.derived).join("\n");
  }
}

/** Fractions follow travel order. A partial interval always includes its clipped path. */
export function flowToSegmentSpeedCsv(
  rows: SegmentSpeedCsvRow[],
  coverageByteLimit?: number,
): string {
  const columns =
    coverageByteLimit === undefined
      ? "plain"
      : rows.some((row) => row.validUntil != null)
        ? "deadlines"
        : "sites";
  const csv = new SegmentSpeedCsv(columns, coverageByteLimit);
  for (const row of rows) csv.add(row);
  return csv.finish();
}
