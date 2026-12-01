import type {
  CongestionTrend,
  Contributor,
  CorridorTrend,
  IrregularityCause,
  IrregularityLevel,
  RoadClassTier,
} from "@openconditions/core";
import type { Feature, Geometry } from "geojson";
import { rfc7946Geometry } from "./rfc7946.js";

/**
 * One row of `road_segment LEFT JOIN segment_speed[_public] LEFT JOIN segment_anomaly` —
 * a directed road segment plus whatever fused speed the tiered-fusion pipeline
 * (`segment-speed.ts`) and optional unusual-traffic / trend / corridor pipeline
 * (`segment-anomalies.ts`) have produced for it. Mirrors the reader queries in
 * `publish-routes.ts` and the attribute set on `conditions.segment_flow` MVT (C4).
 *
 * Speed and anomaly fields are `?: T | null`: a segment with no matching
 * `segment_speed[_public]` or `segment_anomaly` row comes back from the LEFT JOIN
 * with SQL `NULL`, which the postgres driver surfaces as JS `null` (not `undefined`),
 * so the emitter must treat both the same when deciding whether to omit a property.
 */
export interface SegmentSpeedRow {
  segmentId: string;
  dir: "f" | "b";
  highway: string;
  ref?: string | null;
  geojson: string;
  speedRatio?: number | null;
  los?: string | null;
  confidence?: string | null;
  currentKph?: number | null;
  freeFlowKph?: number | null;
  /** ISO timestamp; the caller is responsible for coercing the driver's raw
   * `Date` (postgres-js returns `timestamptz` as `Date`) before this row is
   * built — see the `/segments.geojson` and `/segments/irregularities.geojson` routes. */
  observedAt?: string | null;
  typicalKph?: number | null;
  typicalRatio?: number | null;
  projectedDelaySec?: number | null;
  delayRateSecPerKm?: number | null;
  holidayAdjusted?: boolean | null;
  congestionTrend?: CongestionTrend | null;
  irregularityLevel?: IrregularityLevel | null;
  irregularityCause?: IrregularityCause | null;
  irregularitySince?: string | null;
  corridorId?: string | null;
  fieldLineageComplete?: Record<string, boolean> | null;
  fieldSources?: Record<string, string[]> | null;
  fieldContributors?: Record<string, Contributor[]> | null;
}

/**
 * Projects segment-speed rows into a GeoJSON FeatureCollection for the
 * colored-segment overlay (`GET /segments.geojson`), active irregularities
 * (`GET /segments/irregularities.geojson`), and the OpenMapX `getFlow` provider
 * source. A base segment with no fused speed yet (no `segment_speed[_public]`
 * row) arrives with every speed-related field null/undefined; those are dropped
 * from `properties` entirely (never sent as `null`) so the consumer's own "no
 * speed row -> los: unknown, confidence: typical" mapping (C4) stays the single
 * place that invents a default, rather than this emitter guessing one. The
 * `!= null` guard omits both `null` (real LEFT-JOIN miss from the driver) and
 * `undefined` (an in-memory row that never set it). A segment drawn across the
 * antimeridian is cut there into a MultiLineString (`rfc7946Geometry`).
 */
export function segmentsToGeoJSON(rows: SegmentSpeedRow[]): {
  type: "FeatureCollection";
  features: unknown[];
} {
  const features: Feature[] = rows.map((row) => {
    const properties: Record<string, unknown> = {
      segment_id: row.segmentId,
      dir: row.dir,
      highway: row.highway,
    };
    if (row.ref != null) properties["ref"] = row.ref;
    if (row.speedRatio != null) properties["speed_ratio"] = row.speedRatio;
    if (row.los != null) properties["los"] = row.los;
    if (row.confidence != null) properties["confidence"] = row.confidence;
    if (row.currentKph != null) properties["current_kph"] = row.currentKph;
    if (row.freeFlowKph != null) properties["free_flow_kph"] = row.freeFlowKph;
    if (row.observedAt != null) properties["observed_at"] = row.observedAt;
    if (row.typicalKph != null) properties["typical_kph"] = row.typicalKph;
    if (row.typicalRatio != null) properties["typical_ratio"] = row.typicalRatio;
    if (row.projectedDelaySec != null) properties["projected_delay_sec"] = row.projectedDelaySec;
    if (row.delayRateSecPerKm != null) properties["delay_rate_sec_per_km"] = row.delayRateSecPerKm;
    if (row.holidayAdjusted != null) properties["holiday_adjusted"] = row.holidayAdjusted;
    if (row.congestionTrend != null) properties["congestion_trend"] = row.congestionTrend;
    if (row.irregularityLevel != null) properties["irregularity_level"] = row.irregularityLevel;
    if (row.irregularityCause != null) properties["irregularity_cause"] = row.irregularityCause;
    if (row.irregularitySince != null) properties["irregularity_since"] = row.irregularitySince;
    if (row.corridorId != null) properties["corridor_id"] = row.corridorId;
    if (row.fieldSources != null || row.fieldContributors != null)
      properties["lineage_version"] = 1;
    if (row.fieldLineageComplete != null)
      properties["field_lineage_complete"] = row.fieldLineageComplete;
    if (row.fieldSources != null) properties["field_sources"] = row.fieldSources;
    if (row.fieldContributors != null) properties["field_contributors"] = row.fieldContributors;
    return {
      type: "Feature",
      geometry: rfc7946Geometry(JSON.parse(row.geojson) as Geometry),
      properties,
    };
  });
  return { type: "FeatureCollection", features };
}

/** One stitched multi-segment unusual-traffic corridor row for `GET /segments/corridors.geojson`. */
export interface CorridorAnomalyRow {
  corridorId: string;
  headSegmentId: string;
  segmentIds: string[];
  activeSegmentIds: string[];
  segmentCount: number;
  geojson: string;
  highway: string;
  ref?: string | null;
  roadClassTier: RoadClassTier;
  lengthM: number;
  currentKph: number;
  typicalKph: number;
  typicalRatio: number;
  projectedDelaySec: number;
  delayRateSecPerKm: number;
  congestionTrend?: CorridorTrend | null;
  irregularityLevel: IrregularityLevel;
  irregularityCause?: IrregularityCause | null;
  holidayAdjusted: boolean;
  detectedAt: string;
  validUntil: string;
  fieldLineageComplete?: Record<string, boolean> | null;
  fieldSources?: Record<string, string[]> | null;
  fieldContributors?: Record<string, Contributor[]> | null;
}

/**
 * Projects stitched unusual-traffic corridor rows into a GeoJSON FeatureCollection
 * for `GET /segments/corridors.geojson`. Cuts antimeridian geometries cleanly via
 * `rfc7946Geometry`.
 */
export function corridorsToGeoJSON(rows: CorridorAnomalyRow[]): {
  type: "FeatureCollection";
  features: unknown[];
} {
  const features: Feature[] = rows.map((row) => {
    const properties: Record<string, unknown> = {
      corridor_id: row.corridorId,
      head_segment_id: row.headSegmentId,
      segment_ids: row.segmentIds,
      active_segment_ids: row.activeSegmentIds,
      segment_count: row.segmentCount,
      highway: row.highway,
      road_class_tier: row.roadClassTier,
      length_m: row.lengthM,
      current_kph: row.currentKph,
      typical_kph: row.typicalKph,
      typical_ratio: row.typicalRatio,
      projected_delay_sec: row.projectedDelaySec,
      delay_rate_sec_per_km: row.delayRateSecPerKm,
      irregularity_level: row.irregularityLevel,
      holiday_adjusted: row.holidayAdjusted,
      detected_at: row.detectedAt,
      valid_until: row.validUntil,
    };
    if (row.ref != null) properties["ref"] = row.ref;
    if (row.congestionTrend != null) properties["congestion_trend"] = row.congestionTrend;
    if (row.irregularityCause != null) properties["irregularity_cause"] = row.irregularityCause;
    if (row.fieldSources != null || row.fieldContributors != null)
      properties["lineage_version"] = 1;
    if (row.fieldLineageComplete != null)
      properties["field_lineage_complete"] = row.fieldLineageComplete;
    if (row.fieldSources != null) properties["field_sources"] = row.fieldSources;
    if (row.fieldContributors != null) properties["field_contributors"] = row.fieldContributors;
    return {
      type: "Feature",
      geometry: rfc7946Geometry(JSON.parse(row.geojson) as Geometry),
      properties,
    };
  });
  return { type: "FeatureCollection", features };
}
