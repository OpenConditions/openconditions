/**
 * The parse-local intermediate of the flow parsers: what one source record
 * says about one measurement site, before the assembler turns a poll's worth
 * of them into `measurement_site` features, `traffic.*` readings and derived
 * congestion situations. Nothing outside this package sees it.
 */
import { type DirectionRef, datexLaneToIndex } from "@openconditions/model";
import {
  type BaselineMethod,
  type FlowGeometry,
  type Los,
  losFromSpeedRatio,
  OCCUPANCY,
  VOLUME,
} from "@openconditions/road-network";
import type { TimePosition } from "./feed-schema.js";
import type { FlowContext, FlowSite, FlowSites } from "./flow-output.js";
import type { SourceDescriptor } from "./types.js";

/** A stream within a site, as the site's `sensor_channel` component describes it. */
export interface ChannelSpec {
  key: string;
  property: string;
  /** The model's left-first lane index. */
  lane?: number;
  vehicleClass?: string;
  direction?: DirectionRef;
}

/** One value of one channel. */
export interface ChannelReading extends ChannelSpec {
  value: number;
  periodSec?: number;
  sampleCount?: number;
}

/** What one source record says about one site. */
export interface FlowReading {
  /** The site's source-local id; every reading of one site shares it. */
  site: string;
  /**
   * The local id of the record when the source splits one site into several
   * lines; a derived congestion situation is drafted per line.
   */
  line?: string;
  geometry: FlowGeometry;
  /** The source's time of the reading. */
  at?: string;
  /** Where in the reading's period `at` lies; its end when absent. */
  timePosition?: TimePosition;
  periodSec?: number;
  speedKph?: number;
  /** Vehicles behind the speed, when the source counts them. */
  sampleCount?: number;
  /** The source's confidence in the reading, 0–1. */
  confidence?: number;
  los: Los;
  /** An explicit outage clears a previously declared level of service. */
  sensorDown?: true;
  /** Set when `los` was computed from speed and free-flow speed rather than stated. */
  losDerived?: true;
  freeFlowKph?: number;
  freeFlowSource?: BaselineMethod;
  speedRatio?: number;
  /** Vehicles per hour. */
  volume?: number;
  /** Percent of the period a detector was occupied. */
  occupancy?: number;
  /** Average speed per model vehicle class. */
  classSpeeds?: Record<string, number>;
  /** The direction as the source writes it. */
  direction?: string;
  /** The direction as a model reference, when the parser knows it exactly. */
  directionRef?: DirectionRef;
  road?: FlowSite["road"];
  /** Values of the site's channels. */
  channels?: ChannelReading[];
  /** Channels the site declares whether or not they report this poll. */
  declaredChannels?: ChannelSpec[];
  name?: string;
  nameLang?: string;
  laneCount?: number;
  equipment?: string;
}

/** One payload of a flow feed, read. */
export interface FlowParse {
  readings: FlowReading[];
  /**
   * Set when the document could not be read at all (an unreadable body, or no
   * recognisable publication), as opposed to a well-formed document with no
   * readings this cycle. A failed parse must never read as "no readings".
   */
  failed?: boolean;
}

export type FlowParser = (
  input: string | Buffer,
  src: SourceDescriptor,
  sites: FlowSites | undefined,
  ctx: FlowContext,
) => FlowParse;

/**
 * Upper plausibility bound for a speed reading, in km/h. A reading at or
 * above it is a sensor or feed glitch, never a vehicle speed. The assembler
 * holds every format to the bounds here ({@link withoutGlitches}); a parser asks
 * only where it picks or averages one value of several, before it does.
 */
export const ABSURD_SPEED_KPH = 250;

/** A speed a parser keeps: finite, not negative (no-data sentinels), below the glitch bound. */
export function plausibleSpeed(v: number | undefined): v is number {
  return v !== undefined && Number.isFinite(v) && v >= 0 && v < ABSURD_SPEED_KPH;
}

/** A share of the period in percent. */
const plausibleShare = (v: number) => v >= 0 && v <= 100;

/** A count or rate of vehicles. */
const plausibleCount = (v: number) => Number.isFinite(v) && v >= 0;

/** Whether a value of this property can be one. */
function plausibleValue(property: string, value: number): boolean {
  if (property === OCCUPANCY) return plausibleShare(value);
  return property === VOLUME ? plausibleCount(value) : plausibleSpeed(value);
}

/**
 * A reading without the values no traffic has: speeds no vehicle drives, shares
 * past the whole, counts below none. What was computed from such a speed goes
 * with it. A level of service the source states itself stays.
 */
export function withoutGlitches(reading: FlowReading): FlowReading {
  const r = { ...reading };
  const badSpeed = r.speedKph !== undefined && !plausibleSpeed(r.speedKph);
  const badFreeFlow = r.freeFlowKph !== undefined && !plausibleSpeed(r.freeFlowKph);
  if (badSpeed) {
    delete r.speedKph;
    delete r.sampleCount;
  }
  if (badSpeed || badFreeFlow) {
    delete r.freeFlowKph;
    delete r.freeFlowSource;
    delete r.speedRatio;
    if (r.losDerived) r.los = "unknown";
    delete r.losDerived;
  }
  if (r.volume !== undefined && !plausibleCount(r.volume)) delete r.volume;
  if (r.occupancy !== undefined && !plausibleShare(r.occupancy)) delete r.occupancy;
  if (r.classSpeeds !== undefined) {
    const kept = Object.entries(r.classSpeeds).filter(([, speed]) => plausibleSpeed(speed));
    r.classSpeeds = Object.fromEntries(kept);
  }
  if (r.channels !== undefined)
    r.channels = r.channels.filter(({ property, value }) => plausibleValue(property, value));
  return r;
}

/**
 * A DATEX traffic status token (or a feed's mapping onto one) as a level of
 * service. DATEX v3's `slow` (traffic moving below its normal speed without
 * queuing) reads as heavy, as v2's `slowTraffic` does.
 */
function mapDatexTrafficStatus(raw: string | undefined): Los {
  if (!raw) return "unknown";
  const lower = raw.toLowerCase().trim();
  if (lower === "freeflow" || lower === "free_flow" || lower === "normaltraffic")
    return "free_flow";
  if (
    lower === "heavy" ||
    lower === "heavy_traffic" ||
    lower === "slowtraffic" ||
    lower === "slow"
  ) {
    return "heavy";
  }
  if (lower === "queuing" || lower === "congested") return "queuing";
  if (lower === "stationary" || lower === "standstill") return "stationary";
  if (lower === "blocked" || lower === "impossible") return "blocked";
  return "unknown";
}

/** A stated traffic status no level of service reads; DATEX's own `unknown` states none. */
export function unreadStatus(raw: string | undefined): boolean {
  const t = raw?.trim();
  return !!t && t.toLowerCase() !== "unknown" && mapDatexTrafficStatus(t) === "unknown";
}

/**
 * The shared level-of-service rules of a measured site: a stated status wins;
 * otherwise a speed against a free-flow speed the feed carries gives a
 * computed level. Returns null when the site has no geometry or nothing to
 * say (neither a speed nor a level, nor any other value).
 */
export function measuredReading(
  fields: Omit<FlowReading, "los" | "losDerived" | "speedRatio" | "freeFlowSource" | "geometry"> & {
    geometry: FlowGeometry | null | undefined;
    trafficStatus?: string;
  },
): FlowReading | null {
  const { trafficStatus, geometry, ...rest } = fields;
  if (!geometry) return null;
  let los = mapDatexTrafficStatus(trafficStatus);
  const { speedKph, freeFlowKph } = rest;
  const ratio =
    speedKph !== undefined && freeFlowKph !== undefined && freeFlowKph > 0
      ? speedKph / freeFlowKph
      : undefined;
  const losDerived = los === "unknown" && ratio !== undefined;
  if (losDerived) los = losFromSpeedRatio(ratio);
  const reading: FlowReading = {
    ...rest,
    geometry,
    los,
    ...(losDerived ? { losDerived: true as const } : {}),
    ...(freeFlowKph !== undefined ? { freeFlowSource: "native" as const } : {}),
    ...(ratio !== undefined ? { speedRatio: ratio } : {}),
  };
  return saysSomething(reading) ? reading : null;
}

/** A reading with any value worth drafting. */
export function saysSomething(r: FlowReading): boolean {
  return (
    r.speedKph !== undefined ||
    r.los !== "unknown" ||
    r.sensorDown === true ||
    r.volume !== undefined ||
    r.occupancy !== undefined ||
    (r.classSpeeds !== undefined && Object.keys(r.classSpeeds).length > 0) ||
    (r.channels !== undefined && r.channels.length > 0)
  );
}

/**
 * Countries that drive on the left, of those whose feeds number lanes. A
 * DATEX lane counted from the verge is then already counted from the left.
 */
const LEFT_HAND_TRAFFIC = new Set(["GB", "IE", "HK", "SG", "AU", "NZ", "JP", "IN", "ZA", "MY"]);

/**
 * A source lane number as the model's left-first lane index, using the site's
 * lane count where the source counts from the verge. Undefined when it cannot
 * be converted.
 */
export function laneIndex(
  lane: number | undefined,
  src: SourceDescriptor,
  laneCount: number | undefined,
): number | undefined {
  if (lane === undefined) return undefined;
  const index = datexLaneToIndex(lane, {
    drivingSide: src.country !== undefined && LEFT_HAND_TRAFFIC.has(src.country) ? "left" : "right",
    ...(laneCount !== undefined ? { lanesTotal: laneCount } : {}),
    numbering: src.laneNumbering ?? "standard",
  });
  return index ?? undefined;
}

/** A DATEX `laneN` token as its number. */
export function datexLaneNumber(raw: string | undefined): number | undefined {
  const m = raw === undefined ? null : /^lane(\d+)$/i.exec(raw.trim());
  return m ? Number(m[1]) : undefined;
}

/**
 * DATEX vehicle types as model vehicle classes. A type the model has no
 * class for, and a length band, stay unclassified: such a stream is neither
 * all vehicles nor a class.
 */
const DATEX_VEHICLE_CLASSES: Record<string, string> = {
  anyvehicle: "any",
  car: "car",
  van: "van",
  lorry: "truck",
  heavylorry: "hgv",
  heavygoodsvehicle: "hgv",
  articulatedvehicle: "hgv",
  bus: "bus",
  motorcycle: "motorcycle",
  moped: "moped",
  bicycle: "bicycle",
  caravan: "caravan",
  trailer: "trailer",
  agriculturalvehicle: "agricultural",
};

export function datexVehicleClass(raw: string | undefined): string | undefined {
  return raw === undefined ? undefined : DATEX_VEHICLE_CLASSES[raw.trim().toLowerCase()];
}

/**
 * The site speed of several speed streams: the mean weighted by the vehicles
 * behind each when every stream counts them, else the best-supported stream
 * (the most inputs, the first on a tie). Streams of all vehicles are used
 * when the site declares any; otherwise every stream.
 */
export function siteSpeed(
  samples: readonly { speed: number; count?: number; vehicleClass?: string }[],
): { speedKph: number; sampleCount?: number } | undefined {
  const any = samples.filter((s) => s.vehicleClass === "any");
  const used = any.length > 0 ? any : samples;
  const first = used[0];
  if (!first) return undefined;
  if (
    used.every(
      (s): s is { speed: number; count: number; vehicleClass?: string } => s.count !== undefined,
    )
  ) {
    const n = used.reduce((sum, s) => sum + s.count, 0);
    const speedKph = used.reduce((sum, s) => sum + s.speed * s.count, 0) / n;
    return { speedKph, sampleCount: n };
  }
  let best = first;
  for (const s of used) if ((s.count ?? 1) > (best.count ?? 1)) best = s;
  return { speedKph: best.speed };
}

/**
 * The site volume of several flow streams: the sum of the streams counting
 * all vehicles (one per lane), or of the classified ones when none counts all
 * vehicles (classes partition the traffic), or the single stream of a site
 * that has only one. Undefined when the streams cannot be told apart.
 */
export function siteVolume(
  samples: readonly { rate: number; vehicleClass?: string }[],
): number | undefined {
  const sum = (xs: readonly { rate: number }[]) => xs.reduce((s, x) => s + x.rate, 0);
  const any = samples.filter((s) => s.vehicleClass === "any");
  if (any.length > 0) return sum(any);
  if (samples.length === 1 && samples[0] !== undefined) return samples[0].rate;
  if (samples.length > 0 && samples.every((s) => s.vehicleClass !== undefined)) {
    return sum(samples);
  }
  return undefined;
}

/** The mean of a list, undefined when empty. */
export function mean(xs: readonly number[]): number | undefined {
  return xs.length === 0 ? undefined : xs.reduce((s, x) => s + x, 0) / xs.length;
}
