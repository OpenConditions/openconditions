import type { MergedSource } from "@openconditions/model";
import type { LineString, MultiLineString, Point } from "geojson";

/** The properties a traffic sensor's readings report. */
export const SPEED = "traffic.speed";
export const VOLUME = "traffic.volume";
export const OCCUPANCY = "traffic.occupancy";
export const LOS = "traffic.los";
export const CLASS_SPEED = "traffic.vehicle_class_speed";

export type Los = "free_flow" | "heavy" | "queuing" | "stationary" | "blocked" | "unknown";

/** Geometry shapes a measurement site can carry. */
export type FlowGeometry = Point | LineString | MultiLineString;

/** The single free-flow ratio to level-of-service ladder. */
export function losFromSpeedRatio(ratio: number): Los {
  if (ratio >= 0.85) return "free_flow";
  if (ratio >= 0.5) return "heavy";
  if (ratio >= 0.15) return "queuing";
  return "stationary";
}

/** Levels of service a derived congestion situation is drafted for. */
export const QUEUING_LOS: ReadonlySet<Los> = new Set(["queuing", "stationary", "blocked"]);

/** What one flow poll yields. */
export interface FlowOutput {
  /** `measurement_site` drafts, with `sensor_channel` components where lanes or classes exist. */
  features: Record<string, unknown>[];
  /** `traffic.*` observation drafts. */
  observations: Record<string, unknown>[];
  /** Congestion situation drafts derived from the readings' levels of service. */
  situations: Record<string, unknown>[];
  /** The features are all the source has: a stored one that is not among them has been withdrawn. */
  featuresComplete?: boolean;
}

/** Where a stored free-flow speed came from. */
export type BaselineMethod = "native" | "derived" | "osm_maxspeed";

/** A stored free-flow speed of a site, and how it was obtained. */
export interface FlowBaseline {
  freeFlowKph: number;
  method: BaselineMethod;
  /** A location-specific baseline must also match the incoming, still unpersisted reading. */
  location?: unknown;
  /** Exact captured suppliers of an admitted historical-derived denominator. */
  upstream?: MergedSource["upstream"];
}
