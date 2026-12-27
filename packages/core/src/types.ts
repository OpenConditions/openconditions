import type { RoutingRights } from "@openconditions/model";
import type { Geometry, LineString, MultiLineString, Point } from "geojson";

export type GeoJsonGeometry = Geometry;
export type LineStringGeometry = LineString;
export type MultiLineStringGeometry = MultiLineString;
export type PointGeometry = Point;

export interface Attribution {
  provider: string;
  license: string;
  url?: string;
  parentSourceId?: string;
  childSourceId?: string;
  policyIds?: string[];
  rights?: RoutingRights;
}

/** A parser's severity: `none` is a declared rating of no impact on traffic, not a missing one. */
export type Severity = "none" | "low" | "medium" | "high" | "critical" | "unknown";

export type Confidence = "observed" | "likely" | "possible" | "unknown";

export type {
  /**
   * How precisely a parsed record's geometry or extent is known. Parsers default
   * to `exact`. The `*_res` values mark deliberately coarsened geometry and the
   * `*_unknown` values mark an open-ended or missing extent boundary.
   */
  Fuzziness,
  /** A record's privacy tier governs how it may be exposed or aggregated. */
  PrivacyClass,
} from "@openconditions/model";

/** Outcome of binding an event to the directed segment spine (derived, never parser-supplied). */
export const BINDING_STATUSES = [
  "exact",
  "likely",
  "ambiguous",
  "unresolved",
  "no_coverage",
  "not_applicable",
  "obsolete",
] as const;
export type BindingStatus = (typeof BINDING_STATUSES)[number];

/** Whether the resolver could decide the travel direction. `both` = bound in both directions of a bidirectional way. */
export const DIRECTION_MODES = ["single", "both", "unknown"] as const;
export type DirectionMode = (typeof DIRECTION_MODES)[number];

/** One directed segment an event occupies, with the occupied fraction range along its geometry. */
export interface SegmentSpan {
  segmentId: string;
  wayId: number;
  dir: "f" | "b";
  startFraction: number;
  endFraction: number;
}
