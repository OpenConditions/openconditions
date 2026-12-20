import { type Effect, effectValidity, type Validity } from "@openconditions/model";
import type { CifsIncidentCode, CifsXsdSubtype } from "@openconditions/model-roads";
import {
  type CifsLane,
  type CifsParentEvent,
  type CifsRec,
  type CifsSource,
  canonicalJson,
  cleanText,
  codePointLength,
  firstText,
} from "./situation-cifs-types.js";

const FALLBACK_DESCRIPTIONS: Readonly<Record<string, string>> = {
  ROAD_CLOSED: "Road closed",
  ROAD_CLOSED_CONSTRUCTION: "Road closed due to construction",
  ROAD_CLOSED_EVENT: "Road closed due to event",
  ROAD_CLOSED_HAZARD: "Road closed due to hazard",
  ACCIDENT: "Accident",
  ACCIDENT_MAJOR: "Major accident",
  ACCIDENT_MINOR: "Minor accident",
  HAZARD: "Road hazard",
  HAZARD_ON_ROAD_CONSTRUCTION: "Roadworks",
  HAZARD_ON_ROAD_LANE_CLOSED: "Lane closed",
  JAM: "Traffic jam",
  POLICE: "Police activity",
};

export function closureSubtypeOf(situation: CifsRec): CifsXsdSubtype | undefined {
  const kind = String(situation["kind"] ?? "");
  if (kind === "roadworks") return "ROAD_CLOSED_CONSTRUCTION";
  if (kind === "public_event") return "ROAD_CLOSED_EVENT";
  if (kind === "road_hazard" || kind === "weather_condition" || kind === "road_condition") {
    return "ROAD_CLOSED_HAZARD";
  }
  return undefined;
}

export function refineAccidentCode(situation: CifsRec, code: CifsIncidentCode): CifsIncidentCode {
  if (code.type !== "ACCIDENT" || code.subtype !== undefined) return code;
  const label = (situation["severity"] as { label?: string } | undefined)?.label;
  if (label === "major" || label === "critical") {
    return { type: "ACCIDENT", subtype: "ACCIDENT_MAJOR" };
  }
  if (label === "minor") {
    return { type: "ACCIDENT", subtype: "ACCIDENT_MINOR" };
  }
  return code;
}

function isPartialClosureVehicleImpact(
  impact: Extract<Effect, { kind: "lane_restriction" }>["vehicleImpact"],
): boolean {
  return (
    impact === "some_lanes_closed" ||
    impact === "some_lanes_closed_merge_left" ||
    impact === "some_lanes_closed_merge_right" ||
    impact === "some_lanes_closed_split"
  );
}

/**
 * Whether a `lane_restriction` effect carries affirmative, internally consistent
 * evidence that at least one lane is closed (eligible for
 * `HAZARD_ON_ROAD_LANE_CLOSED`). Rejects `all_lanes_open*` shifts, traffic
 * control impacts, and contradictory lane counts/lists.
 */
export function isAffirmativeLaneClosure(
  effect: Extract<Effect, { kind: "lane_restriction" }>,
): boolean {
  if (effect.lanesClosed === 0 || effect.lanesRestricted === 0) return false;
  if (
    effect.lanesClosed !== undefined &&
    effect.lanesRestricted !== undefined &&
    effect.lanesRestricted < effect.lanesClosed
  ) {
    return false;
  }
  const raw = effect.lanes;
  let closedInList = 0;
  let openInList = 0;
  if (raw && raw.length > 0) {
    for (const lane of raw) {
      if (lane.status === "closed") closedInList++;
      else if (lane.status === "open") openInList++;
    }
    if (effect.lanesClosed !== undefined && closedInList > effect.lanesClosed) return false;
    if (effect.lanesRestricted !== undefined && closedInList > effect.lanesRestricted) {
      return false;
    }
    if (effect.lanesTotal !== undefined && raw.length === effect.lanesTotal && closedInList === 0) {
      return false;
    }
  }
  if (effect.vehicleImpact === "all_lanes_closed") {
    if (openInList > 0) return false;
    if (effect.lanesOperational !== undefined && effect.lanesOperational > 0) return false;
    if (
      effect.lanesTotal !== undefined &&
      effect.lanesClosed !== undefined &&
      effect.lanesClosed < effect.lanesTotal
    ) {
      return false;
    }
    return true;
  }
  if (isPartialClosureVehicleImpact(effect.vehicleImpact)) {
    return true;
  }
  if (effect.vehicleImpact === "unknown") {
    return (effect.lanesClosed ?? 0) > 0 || closedInList > 0;
  }
  return false;
}

/**
 * Extracts a full, contiguous `1..N` CIFS `<lanes>` layout only when the lane
 * array is complete, traffic-eligible, partial (both closed and open lanes),
 * and consistent with every declared lane count and `vehicleImpact` on the effect.
 */
export function extractCompleteLanes(
  effect: Extract<Effect, { kind: "lane_restriction" }>,
): CifsLane[] | undefined {
  if (!isPartialClosureVehicleImpact(effect.vehicleImpact) && effect.vehicleImpact !== "unknown") {
    return undefined;
  }
  const raw = effect.lanes;
  if (!raw || raw.length === 0) return undefined;
  const sorted = [...raw].sort((a, b) => a.index - b.index);
  const out: CifsLane[] = [];
  let closedCount = 0;
  for (const [i, lane] of sorted.entries()) {
    if (lane.index !== i + 1 || lane.index > 99) return undefined;
    if (lane.status !== "open" && lane.status !== "closed") return undefined;
    if (lane.type !== undefined && lane.type !== "general") return undefined;
    if (lane.status === "closed") closedCount++;
    out.push({
      order: lane.index,
      type: "LANE",
      status: lane.status === "closed" ? "CLOSED" : "OPEN",
    });
  }
  const openCount = out.length - closedCount;
  // CIFS <lanes> is only valid for partial closures (at least one closed and one open lane).
  if (closedCount === 0 || closedCount === out.length) return undefined;
  // Reconcile against declared counts so a partial or contradictory array is never emitted.
  if (effect.lanesTotal !== undefined && effect.lanesTotal !== out.length) return undefined;
  if (effect.lanesClosed !== undefined && effect.lanesClosed !== closedCount) return undefined;
  if (effect.lanesRestricted !== undefined && effect.lanesRestricted !== closedCount) {
    return undefined;
  }
  if (effect.lanesOperational !== undefined && effect.lanesOperational !== openCount) {
    return undefined;
  }
  return out;
}

export function effectSemantics(effect: Effect, validity: Validity): string {
  const { id: _id, sourceRecordRef: _ref, source: _source, ...fields } = effect;
  return canonicalJson({ ...fields, validity: effectValidity(effect, validity) });
}

export function laneStatementSignature(
  effect: Extract<Effect, { kind: "lane_restriction" }>,
): string {
  return canonicalJson({
    vehicleImpact: effect.vehicleImpact,
    lanesTotal: effect.lanesTotal ?? null,
    lanesClosed: effect.lanesClosed ?? null,
    lanesRestricted: effect.lanesRestricted ?? null,
    lanesOperational: effect.lanesOperational ?? null,
    lanes: effect.lanes ?? null,
  });
}

export function sourceOf(situation: CifsRec): CifsSource | undefined {
  const prov = situation["provenance"] as CifsRec | undefined;
  const info = prov?.["informationSource"] as
    | { id?: string; name?: { text?: string }[] }
    | undefined;
  if (!info) return undefined;
  const name = firstText(info.name);
  const reference = cleanText(info.id) ?? name;
  if (!reference || codePointLength(reference) < 1) return undefined;
  return {
    reference,
    ...(name !== undefined && codePointLength(name) >= 1 ? { name } : {}),
  };
}

export function parentEventOf(situation: CifsRec): CifsParentEvent | undefined {
  const externalIds = situation["externalIds"] as
    | Array<{ scheme?: string; id?: string }>
    | undefined;
  if (!Array.isArray(externalIds)) return undefined;
  for (const ext of externalIds) {
    if (ext?.scheme !== "cifs:parent_event") continue;
    const cleaned = cleanText(ext.id);
    if (cleaned !== undefined && codePointLength(cleaned) >= 3) {
      return { id: cleaned };
    }
  }
  return undefined;
}

export function streetOf(location: CifsRec): string | undefined {
  const roads = location["roads"] as CifsRec[] | undefined;
  if (!roads || roads.length === 0) return undefined;
  for (const road of roads) {
    const name = firstText(road["name"]);
    if (name !== undefined && codePointLength(name) >= 2) return name;
    const ref = cleanText(road["ref"]);
    if (ref !== undefined && codePointLength(ref) >= 2) return ref;
  }
  return undefined;
}

export function descriptionOf(situation: CifsRec, code: CifsIncidentCode): string {
  const desc = firstText(situation["description"]) ?? firstText(situation["headline"]);
  if (desc !== undefined && codePointLength(desc) >= 1) return desc;
  return (
    FALLBACK_DESCRIPTIONS[code.subtype ?? code.type] ??
    FALLBACK_DESCRIPTIONS[code.type] ??
    code.type
  );
}
