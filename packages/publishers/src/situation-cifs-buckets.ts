import type { DirectionRef, Effect, Validity } from "@openconditions/model";
import type { ProjectionDiagnostics } from "./export-diagnostics.js";
import { omittedPath, type ProjectionEffect, projectionStateAt } from "./export-validity.js";
import { effectiveWindowsOverlap } from "./situation-cifs-schedule.js";
import {
  type CifsIncident,
  type CifsRec,
  type CifsSchedule,
  canonicalJson,
  directionKey,
  effectiveDirectionOf,
  effectiveLocationOf,
  encodeIdPart,
  hasOwnPlace,
  validityKey,
} from "./situation-cifs-types.js";

/** Closure scopes representing motor-vehicle road closures representable as CIFS ROAD_CLOSED. */
const ROAD_CLOSURE_SCOPES = new Set(["road", "carriageway", "ramp", "bridge", "tunnel"]);

/** Action statuses that are not confirmed and must never be exported even when scheduled. */
const UNCONFIRMED_SCHEDULED_ACTIONS = new Set(["rejected", "requested"]);

export interface CandidateBucket {
  isMain: boolean;
  rawId: string;
  splitEffectId?: string;
  location: CifsRec;
  locationPath: string;
  direction: DirectionRef | undefined;
  directionPath: string;
  validity: Validity;
  validityPath: string;
  effects: ProjectionEffect[];
  anchorEffect?: Effect;
}

export interface LaneWindowClaim {
  bucketIndex: number;
  polyline: string;
  direction: "ONE_DIRECTION" | "BOTH_DIRECTIONS";
  validity: Validity;
  schedule: CifsSchedule | undefined;
  tz: string | undefined;
  signature: string;
}

export interface BuiltCandidate {
  bucketIndex: number;
  incident: CifsIncident;
  bucket: CandidateBucket;
}

export function buildCandidateBuckets(
  situation: CifsRec,
  allEffects: readonly ProjectionEffect[],
  diagnostics: ProjectionDiagnostics,
): { rawSituationId: string; buckets: CandidateBucket[] } {
  const rootValidity = situation["validity"] as Validity;
  const rootValidityKey = validityKey(rootValidity);
  const rootLocation = situation["location"] as CifsRec;
  const rootDirection = rootLocation["direction"] as DirectionRef | undefined;
  const rootDirectionKey = directionKey(rootDirection);

  const mainEffects: ProjectionEffect[] = [];
  const splitMap = new Map<string, ProjectionEffect[]>();

  for (const ctx of allEffects) {
    const ownPlace = hasOwnPlace(ctx.effect);
    const effDir = effectiveDirectionOf(situation, ctx.effect);
    const effDirKey = directionKey(effDir);
    const effValKey = validityKey(ctx.validity);
    if (!ownPlace && effValKey === rootValidityKey && effDirKey === rootDirectionKey) {
      mainEffects.push(ctx);
    } else {
      const placeKey = ownPlace ? canonicalJson(ctx.effect.location) : "__root__";
      const key = `${placeKey}|${effValKey}|${effDirKey}`;
      const list = splitMap.get(key) ?? [];
      list.push(ctx);
      splitMap.set(key, list);
    }
  }

  const rawSituationId = String(situation["id"]);
  const encodedSituationId = encodeIdPart(rawSituationId);
  const buckets: CandidateBucket[] = [
    {
      isMain: true,
      rawId: encodedSituationId,
      location: rootLocation,
      locationPath: "/location",
      direction: rootDirection,
      directionPath: "/location/direction",
      validity: rootValidity,
      validityPath: "/validity",
      effects: mainEffects,
    },
  ];

  const splitGroups = [...splitMap.values()];
  for (const group of splitGroups) {
    group.sort((a, b) => a.effect.id.localeCompare(b.effect.id));
  }
  splitGroups.sort((a, b) => (a[0]?.effect.id ?? "").localeCompare(b[0]?.effect.id ?? ""));

  for (const group of splitGroups) {
    const first = group[0];
    if (first === undefined) continue;
    const ownPlace = hasOwnPlace(first.effect);
    const effPath = diagnostics.effectPath(first.effect);
    const directionPath =
      first.effect.direction !== undefined
        ? `${effPath}/direction`
        : first.effect.location?.direction !== undefined
          ? `${effPath}/location/direction`
          : "/location/direction";
    const encodedEffectId = encodeIdPart(first.effect.id);
    buckets.push({
      isMain: false,
      rawId:
        encodedSituationId.length > 0 && encodedEffectId.length > 0
          ? `${encodedSituationId}#${encodedEffectId}`
          : "",
      splitEffectId: first.effect.id,
      location: effectiveLocationOf(situation, first.effect),
      locationPath: ownPlace ? `${effPath}/location` : "/location",
      direction: effectiveDirectionOf(situation, first.effect),
      directionPath,
      validity: first.validity,
      validityPath: first.validityPath,
      effects: group,
      anchorEffect: first.effect,
    });
  }

  return { rawSituationId, buckets };
}

export function filterActiveBucketEffects(
  effects: readonly ProjectionEffect[],
  at: Date,
  diagnostics: ProjectionDiagnostics,
): ProjectionEffect[] {
  const active: ProjectionEffect[] = [];
  for (const ctx of effects) {
    const projected = projectionStateAt(ctx, at, false);
    const effPath = diagnostics.effectPath(ctx.effect);
    if (projected.state === "ended" || projected.state === "unknown") {
      diagnostics.emit(
        projected.state === "ended" ? "effect_ended" : "effect_time_unknown",
        "effect",
        "omitted",
        omittedPath(ctx, projected, effPath),
        `This effect is not exported at the evaluation instant: ${projected.state}.`,
        ctx.effect,
      );
      continue;
    }
    // Guard scheduled actions too: rejected or unapproved/requested actions must never export.
    if (
      projected.state === "scheduled" &&
      ctx.effect.actionStatus !== undefined &&
      UNCONFIRMED_SCHEDULED_ACTIONS.has(ctx.effect.actionStatus)
    ) {
      diagnostics.emit(
        "effect_time_unknown",
        "effect",
        "omitted",
        `${effPath}/actionStatus`,
        `This scheduled effect is not exported: actionStatus is ${ctx.effect.actionStatus}.`,
        ctx.effect,
      );
      continue;
    }
    active.push(ctx);
  }
  return active;
}

export function filterRoadClosures(
  closures: ReadonlyArray<ProjectionEffect & { effect: Extract<Effect, { kind: "closure" }> }>,
  diagnostics: ProjectionDiagnostics,
): Array<ProjectionEffect & { effect: Extract<Effect, { kind: "closure" }> }> {
  const roadClosures: Array<ProjectionEffect & { effect: Extract<Effect, { kind: "closure" }> }> =
    [];
  for (const c of closures) {
    const effPath = diagnostics.effectPath(c.effect);
    if (!ROAD_CLOSURE_SCOPES.has(c.effect.scope)) {
      diagnostics.emit(
        "unsupported_effect",
        "effect",
        "omitted",
        `${effPath}/scope`,
        `CIFS ROAD_CLOSED does not represent closure scope "${c.effect.scope}".`,
        c.effect,
      );
      continue;
    }
    if (c.effect.compliance !== "mandatory") {
      diagnostics.emit(
        "unsupported_effect",
        "effect",
        "omitted",
        `${effPath}/compliance`,
        `CIFS ROAD_CLOSED requires mandatory compliance; "${c.effect.compliance}" closures are not exported as full road closures.`,
        c.effect,
      );
      continue;
    }
    if (c.effect.laneScope && c.effect.laneScope.length > 0) {
      diagnostics.emit(
        "unsupported_effect",
        "effect",
        "omitted",
        `${effPath}/laneScope`,
        "CIFS ROAD_CLOSED applies to the full roadway and cannot represent a lane-scoped closure.",
        c.effect,
      );
      continue;
    }
    if (
      c.effect.normalization !== "complete" ||
      c.effect.applicability.kind !== "all" ||
      (c.effect.applicability.except?.length ?? 0) > 0
    ) {
      diagnostics.emit(
        "unsupported_effect",
        "effect",
        "omitted",
        effPath,
        "CIFS ROAD_CLOSED requires complete all-vehicle closure evidence.",
        c.effect,
      );
      continue;
    }
    roadClosures.push(c);
  }
  return roadClosures;
}

/**
 * Withholds conflicting lane claims (including all_lanes_open) across overlapping
 * effective windows (intersecting recurring schedules) at the same place & direction.
 */
export function findConflictingLaneBuckets(laneClaims: readonly LaneWindowClaim[]): Set<number> {
  const conflictedBuckets = new Set<number>();
  for (let i = 0; i < laneClaims.length; i++) {
    const a = laneClaims[i];
    if (a === undefined) continue;
    for (let j = i + 1; j < laneClaims.length; j++) {
      const b = laneClaims[j];
      if (b === undefined || a.signature === b.signature) continue;
      if (
        a.polyline === b.polyline &&
        a.direction === b.direction &&
        effectiveWindowsOverlap(a.validity, a.schedule, a.tz, b.validity, b.schedule, b.tz)
      ) {
        conflictedBuckets.add(a.bucketIndex);
        conflictedBuckets.add(b.bucketIndex);
      }
    }
  }
  return conflictedBuckets;
}
