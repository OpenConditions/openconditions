import {
  type RoadConditionRoutingEvidence,
  routingEvidenceReasons,
  type SegmentConditionRow,
} from "@openconditions/core";
import {
  type Effect,
  effectStateAt,
  effectValidity,
  lifecycleInForce,
  routingBlockers,
} from "@openconditions/model";
import type { LineString } from "geojson";

/**
 * One routable-or-evidence effect, flat and snake_case at the top, keyed by
 * directed way spans. `effect` is the model effect itself. A restriction
 * evidence effect carries reason codes in its routing evidence and never
 * routes; it is listed so a consumer knows the road is restricted.
 */
export interface SegmentConditionJson {
  /** `<situationId>#<effectId>`. */
  id: string;
  record_id: string;
  effect_id: string;
  source: string;
  kind: string;
  type: string;
  subtype: string | null;
  severity: string;
  effect: Effect;
  /** Inherited window for a trip crossing a currently active closure later. */
  planning_validity?: SegmentConditionRow["validity"];
  origin: string;
  evidence_state: string | null;
  routing_eligible: boolean;
  binding: { status: string; confidence: number | null; direction_mode: string };
  routing_evidence: RoadConditionRoutingEvidence;
  segments: Array<{
    way_id: number;
    dir: "f" | "b";
    start_fraction: number;
    end_fraction: number;
    geometry: LineString | null;
  }>;
}

export interface SegmentConditionsJson {
  schema_version: 2;
  complete: true;
  generated_at: string;
  at: string;
  resolver_version: string;
  conditions: SegmentConditionJson[];
  /** Bound closures outside the live window, for evaluating a later crossing. */
  scheduled_closures?: SegmentConditionJson[];
}

function iso(v: string | Date | null | undefined): string | null {
  if (v == null) return null;
  return v instanceof Date ? v.toISOString() : String(v);
}

/** Closure scopes off the carriageway: closing them leaves the road open to cars. */
const OFF_CARRIAGEWAY = new Set(["sidewalk", "cycleway", "rest_area", "facility"]);

/** Whether an effect closes the carriageway: a closure of it, or every lane closed. */
export function closesRoad(effect: Effect): boolean {
  if (effect.kind === "closure") return !OFF_CARRIAGEWAY.has(effect.scope);
  return effect.kind === "lane_restriction" && effect.vehicleImpact === "all_lanes_closed";
}

/** The only reason a listed restriction-evidence effect may carry: it reported why it does not apply. */
const EVIDENCE_ONLY = "evidence_reported_unapplied";

/**
 * Projects bound effects in effect at `at` to the routing-consumer JSON. An
 * effect is evaluated against its own validity, else its situation's
 * (`effectStateAt`), so a roadworks phase routes only during its phase, and
 * only under an `active` lifecycle in the live list: a planned, suspended or unknown status
 * keeps the effect out whatever its window says (`lifecycleInForce`). A
 * crowd effect routes only once evidence made its situation routing
 * eligible; a feed effect always may. Anything missing from the evidence
 * (binding currency, rights, freshness, spans) drops the effect: the feed
 * fails closed. A restriction-evidence effect is listed with its blockers as
 * reason codes. The optional scheduled list is separate from the live list.
 * It may include planned closures with a start still ahead of the wall clock.
 */
export function segmentConditionsToJson(
  rows: SegmentConditionRow[],
  at: Date,
  info: { resolverVersion: string; evaluatedAt?: Date; scheduled?: boolean },
): SegmentConditionsJson {
  const conditions: SegmentConditionJson[] = [];
  const scheduled: SegmentConditionJson[] = [];
  const evaluatedAt = info.evaluatedAt ?? at;
  for (const r of rows) {
    const validity = effectValidity(r.effect, r.validity);
    const { state, nextTransitionAt } = effectStateAt(r.effect, r.validity, at);
    const futureStart =
      validity.start !== undefined && Date.parse(validity.start) > evaluatedAt.getTime();
    const upcoming =
      info.scheduled &&
      closesRoad(r.effect) &&
      state === "scheduled" &&
      nextTransitionAt !== null &&
      (lifecycleInForce(validity) || (validity.status === "planned" && futureStart));
    if (!upcoming && (state !== "active" || !lifecycleInForce(validity))) continue;
    // Approval can constrain a future trip only before the announced start.
    // Once that passes, the publisher has to confirm implementation.
    const blockers = routingBlockers(r.effect).filter(
      (reason) =>
        !(
          upcoming &&
          futureStart &&
          r.effect.actionStatus === "approved" &&
          reason === "action_not_routable"
        ),
    );
    if (upcoming && blockers.length) continue;
    if (r.origin === "crowd" && r.routing_eligible !== true) continue;
    const license = r.provenance_attribution?.license;
    const sourceCheckedAt = iso(r.source_checked_at);
    const freshUntil = iso(r.fresh_until);
    if (
      !sourceCheckedAt ||
      !freshUntil ||
      !license ||
      !r.rights ||
      r.binding_resolver_version !== info.resolverVersion ||
      r.segments.length === 0 ||
      r.segments.some((span) => !span.segmentId || span.geometry == null)
    ) {
      continue;
    }
    const dirs = new Set(r.segments.map((span) => span.dir));
    const evidence: RoadConditionRoutingEvidence = {
      schema_version: 2,
      record_class: "situation",
      record_id: r.record_id,
      effect_id: r.effect_id,
      record_revision: r.record_revision,
      binding_revision: r.binding_revision,
      effect_kind: r.effect.kind,
      graph_generation: r.graph_generation,
      resolver_version: r.binding_resolver_version,
      source_id: r.routing_source_id ?? r.source_id,
      child_source_id: r.child_source_id ?? null,
      source_license: license,
      license_url: r.license_url ?? null,
      attribution: r.attribution ?? null,
      record_url: r.source_uri,
      source_checked_at: sourceCheckedAt,
      fresh_until: freshUntil,
      expires_at: iso(r.expires_at),
      valid_from: validity.start ?? null,
      valid_to: validity.end ?? null,
      next_transition_at: nextTransitionAt,
      direction_mode:
        dirs.size > 1 ? "both" : dirs.has("f") ? "forward" : dirs.has("b") ? "reverse" : "unknown",
      applicability: r.effect.applicability,
      rights: r.rights,
      segments: r.segments.map((span) => ({
        segment_id: span.segmentId,
        direction: span.dir === "f" ? "forward" : "reverse",
        from_fraction: span.startFraction,
        to_fraction: span.endFraction,
      })),
      binding_status: r.binding_status as RoadConditionRoutingEvidence["binding_status"],
      reason_codes: blockers,
      evaluated_at: evaluatedAt.toISOString(),
    };
    const reasons = routingEvidenceReasons(evidence, evaluatedAt);
    const listable =
      evidence.reason_codes.length === 0
        ? reasons.length === 0
        : reasons.every(
            (reason) =>
              reason === EVIDENCE_ONLY || (evidence.reason_codes as string[]).includes(reason),
          );
    if (!listable) continue;
    (upcoming ? scheduled : conditions).push({
      id: `${r.record_id}#${r.effect_id}`,
      record_id: r.record_id,
      effect_id: r.effect_id,
      source: r.source_id,
      kind: r.kind,
      type: r.type,
      subtype: r.subtype,
      severity: r.severity,
      // Adding a trip window to the live effect would change its routing
      // decision when the parent has no computable next transition.
      effect: upcoming ? { ...r.effect, validity } : r.effect,
      ...(info.scheduled && !upcoming && !r.effect.validity && closesRoad(r.effect)
        ? { planning_validity: validity }
        : {}),
      origin: r.origin,
      evidence_state: r.evidence_state,
      routing_eligible: r.origin === "crowd" ? r.routing_eligible === true : true,
      binding: {
        status: r.binding_status,
        confidence: r.binding_confidence,
        direction_mode: r.binding_direction_mode,
      },
      routing_evidence: evidence,
      segments: r.segments.map((s) => ({
        way_id: s.wayId,
        dir: s.dir,
        start_fraction: s.startFraction,
        end_fraction: s.endFraction,
        geometry: s.geometry ?? null,
      })),
    });
  }
  return {
    schema_version: 2,
    complete: true,
    generated_at: new Date().toISOString(),
    at: at.toISOString(),
    resolver_version: info.resolverVersion,
    conditions,
    ...(info.scheduled ? { scheduled_closures: scheduled } : {}),
  };
}
