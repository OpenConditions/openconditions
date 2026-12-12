import {
  type FieldContributors,
  readCapturedFieldContributors,
} from "@openmapx/integration-sdk/attribution";
import type { RoadFlowSegment } from "@openmapx/integration-sdk/road";

import type { LiveSources } from "../sources.js";

type Rec = Record<string, unknown>;

const LOS_VALUES: readonly RoadFlowSegment["los"][] = [
  "free_flow",
  "heavy",
  "queuing",
  "stationary",
  "unknown",
];
const CONFIDENCE_VALUES: readonly RoadFlowSegment["confidence"][] = [
  "measured",
  "estimated",
  "typical",
  "unknown",
];

function obj(v: unknown): Rec | undefined {
  return v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Rec) : undefined;
}

function str(v: unknown): string | undefined {
  return typeof v === "string" && v.length > 0 ? v : undefined;
}

function num(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

/** Coerce an upstream `los` value to the union, falling back to `"unknown"`
 * for anything absent or off-list (never trust an arbitrary upstream string). */
function los(v: unknown): RoadFlowSegment["los"] {
  // The SDK's most severe level also covers a declared standstill.
  if (v === "blocked") return "stationary";
  const s = str(v);
  return s && (LOS_VALUES as readonly string[]).includes(s)
    ? (s as RoadFlowSegment["los"])
    : "unknown";
}

/** Coerce an upstream `confidence` value to the union, falling back to
 * `"typical"` for anything absent or off-list. */
function confidence(v: unknown): RoadFlowSegment["confidence"] {
  const s = str(v);
  return s && (CONFIDENCE_VALUES as readonly string[]).includes(s)
    ? (s as RoadFlowSegment["confidence"])
    : "typical";
}

/**
 * A segment's credits as the credits of changed data: OpenConditions projects
 * the sources' readings onto the road graph's segments, fuses them and rates
 * them against a baseline it keeps, so every value a segment shows is derived.
 * Its geometry is the graph's own segment, drawn as it is, and the instance's
 * own crowd reports changed nothing.
 */
function asDerived(fields: FieldContributors | undefined): FieldContributors | undefined {
  if (fields === undefined) return undefined;
  return Object.fromEntries(
    Object.entries(fields).map(([field, credits]) => [
      field,
      field === "geometry"
        ? credits
        : credits.map((c) => (c.sourceId === "crowd" ? c : { ...c, modified: true as const })),
    ]),
  );
}

// A fused row shares its observation time across inputs. Withhold the row
// if any selected value lacks complete credits. Catalogue children already
// carry their parent ID in the receipt. OSM alone can supply a baseline.
function listedFlow(p: Rec, fields: FieldContributors | undefined, sources: LiveSources): boolean {
  const complete = obj(p["field_lineage_complete"]);
  for (const [property, field] of [
    ["current_kph", "speed"],
    ["free_flow_kph", "freeFlow"],
    ["speed_ratio", "ratio"],
    ["los", "los"],
    ["confidence", "confidence"],
  ] as const) {
    if (p[property] == null || (field === "los" && p[property] === "unknown")) continue;
    const credits = fields?.[field];
    if (p["lineage_version"] !== 1 || complete?.[field] !== true || !credits?.length) return false;
    let feed = false;
    for (const { sourceId } of credits) {
      if (sourceId === "openstreetmap") continue;
      if (!sources.has(sourceId)) return false;
      feed = true;
    }
    if (!feed && field !== "freeFlow") return false;
  }
  return true;
}

/**
 * Maps one OpenConditions `/segments.geojson` feature to a `RoadFlowSegment`.
 * A base segment with no fused speed yet arrives with no speed properties at
 * all (the publisher omits null fields rather than sending them as `null`) —
 * that case maps to `los: "unknown"`, `confidence: "typical"`; both fields are
 * required on `RoadFlowSegment`, so this is the single place that invents that
 * default.
 */
function featureToRoadFlowSegment(
  feature: Rec,
  providerId: string,
  sources?: LiveSources,
): RoadFlowSegment | null {
  const geometry = obj(feature["geometry"]);
  const p = obj(feature["properties"]) ?? {};
  const id = str(p["segment_id"]);
  if (geometry?.["type"] !== "LineString" || !Array.isArray(geometry["coordinates"]) || !id) {
    return null;
  }

  const fields = readCapturedFieldContributors(p["field_contributors"]);
  if (sources && !listedFlow(p, fields, sources)) return null;
  return {
    id,
    ...(p["field_contributors"] === undefined ? {} : { fieldContributors: asDerived(fields) }),
    geometry: geometry as unknown as RoadFlowSegment["geometry"],
    ...(num(p["current_kph"]) !== undefined ? { currentSpeedKph: num(p["current_kph"]) } : {}),
    ...(num(p["free_flow_kph"]) !== undefined ? { freeFlowSpeedKph: num(p["free_flow_kph"]) } : {}),
    ...(num(p["speed_ratio"]) !== undefined ? { speedRatio: num(p["speed_ratio"]) } : {}),
    los: los(p["los"]),
    confidence: confidence(p["confidence"]),
    direction: p["dir"] === "b" ? "b" : "f",
    ...(str(p["ref"]) !== undefined ? { roads: str(p["ref"]) } : {}),
    source: providerId,
    ...(str(p["observed_at"]) !== undefined ? { observedAt: str(p["observed_at"]) } : {}),
  };
}

/**
 * The flow segments of a `/segments.geojson` body. A body that is not a feature
 * collection is refused rather than read as no traffic; a feature that does
 * not parse is left out.
 */
export function featureCollectionToRoadFlowSegments(
  body: unknown,
  providerId: string,
  sources?: LiveSources,
): RoadFlowSegment[] {
  const features = obj(body)?.["features"];
  if (!Array.isArray(features)) throw new Error("Malformed flow collection");
  return features.flatMap((feature) => {
    const record = obj(feature);
    const segment = record ? featureToRoadFlowSegment(record, providerId, sources) : null;
    return segment ? [segment] : [];
  });
}
