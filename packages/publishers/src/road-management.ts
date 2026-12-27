import type { Effect } from "@openconditions/model";

/** Motor-vehicle road elements the road closure emitters can represent. */
export const ROAD_CLOSURE_SCOPES: ReadonlySet<string> = new Set([
  "road",
  "carriageway",
  "ramp",
  "bridge",
  "tunnel",
]);

export function isPartialClosureVehicleImpact(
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
 * evidence that at least one lane is closed. Rejects `all_lanes_open*` shifts, traffic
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
