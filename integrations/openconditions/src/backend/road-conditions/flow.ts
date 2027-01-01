import {
  type FieldContributors,
  readCapturedFieldContributors,
} from "@openmapx/integration-sdk/attribution";
import type { RoadFlowSegment } from "@openmapx/integration-sdk/road";

import { optionalRec, type Rec, rec, str } from "../features/record.js";
import type { LiveSources } from "../sources.js";

const LOS_VALUES: readonly RoadFlowSegment["los"][] = [
  "free_flow",
  "heavy",
  "queuing",
  "stationary",
  "blocked",
  "unknown",
];
const CONFIDENCE_VALUES: readonly RoadFlowSegment["confidence"][] = [
  "measured",
  "estimated",
  "typical",
  "unknown",
];

function num(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

/** Coerce an upstream `los` value to the union, falling back to `"unknown"`
 * for anything absent or off-list (never trust an arbitrary upstream string). */
function los(v: unknown): RoadFlowSegment["los"] {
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
  const complete = optionalRec(p["field_lineage_complete"]);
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
 * What a stretch of a segment is known by. A segment has a row for each stretch
 * that was measured on its own, and a host takes two of one id for the same.
 */
function stretchId(p: Rec): string | undefined {
  const id = str(p["segment_id"]);
  const [from, to] = [num(p["from_fraction"]), num(p["to_fraction"])];
  return id === undefined || from === undefined || to === undefined ? id : `${id}@${from}-${to}`;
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
  sources: LiveSources,
): RoadFlowSegment | null {
  const geometry = optionalRec(feature["geometry"]);
  const p = rec(feature["properties"]);
  const id = stretchId(p);
  if (geometry?.["type"] !== "LineString" || !Array.isArray(geometry["coordinates"]) || !id) {
    return null;
  }

  const fields = readCapturedFieldContributors(p["field_contributors"]);
  if (!listedFlow(p, fields, sources)) return null;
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
  sources: LiveSources,
): RoadFlowSegment[] {
  const features = optionalRec(body)?.["features"];
  if (!Array.isArray(features)) throw new Error("Malformed flow collection");
  return features.flatMap((feature) => {
    const record = optionalRec(feature);
    const segment = record ? featureToRoadFlowSegment(record, providerId, sources) : null;
    return segment ? [segment] : [];
  });
}
