import { scheduleTimezoneForGeometry } from "@openconditions/core";
import type { Effect, Geometry } from "@openconditions/model";
import { type CifsIncidentCode, cifsIncidentCodeOf } from "@openconditions/model-roads";
import { effectSemantics } from "./effect-semantics.js";
import { type ExportDiagnosticSink, ProjectionDiagnostics } from "./export-diagnostics.js";
import {
  definesManagementNature,
  type ProjectionEffect,
  projectionEffects,
} from "./export-validity.js";
import { isAffirmativeLaneClosure } from "./road-management.js";
import {
  type BuiltCandidate,
  buildCandidateBuckets,
  filterActiveBucketEffects,
  filterRoadClosures,
  findConflictingLaneBuckets,
  type LaneWindowClaim,
} from "./situation-cifs-buckets.js";
import {
  closureSubtypeOf,
  descriptionOf,
  extractCompleteLanes,
  laneStatementSignature,
  parentEventOf,
  refineAccidentCode,
  sourceOf,
  streetOf,
} from "./situation-cifs-fields.js";
import { serializeGeometryAndDirection } from "./situation-cifs-geometry.js";
import { cifsScheduleOf } from "./situation-cifs-schedule.js";
import {
  type CifsFeed,
  type CifsIncident,
  type CifsLane,
  type CifsRec,
  codePointLength,
  effectiveLocationOf,
  type InternalIncidentResult,
  wireTime,
} from "./situation-cifs-types.js";
import { disambiguateFeedIds, incidentToXml } from "./situation-cifs-xml.js";
import { buildXmlDocument } from "./xml.js";

export type {
  CifsFeed,
  CifsIncident,
  CifsLane,
  CifsParentEvent,
  CifsSchedule,
  CifsSource,
} from "./situation-cifs-types.js";

/**
 * CIFS (Closure and Incident Feed Specification v2) outbound emitter for both
 * XML (`<incidents>`) and JSON (`{ timestamp, incidents }`).
 *
 * Emits only XSD-valid `cifsv2.xsd` values: never writes deprecated
 * `CONSTRUCTION`, `CHIT_CHAT`, or doc-only subtypes. Full `ROAD_CLOSED`
 * incidents require a complete, active or confirmed-scheduled, mandatory,
 * road-wide (non-lane-scoped) `closure` effect, an explicit `validity.start`
 * timestamp, and a non-circular `LineString` of length > 0 m and ≤ 20,000 m on
 * the serialized 6-decimal coordinates. Single-point alerts are exported only
 * for non-closure incidents with explicit bilateral direction
 * (`direction.value === "both"`).
 */

function cifsIncidentsInternal(
  situation: CifsRec,
  at: Date,
  report?: ExportDiagnosticSink,
): InternalIncidentResult[] {
  const diagnostics = new ProjectionDiagnostics(situation, report);
  const blocked = diagnostics.blocked("cifs", {
    timing: (validity, effect) => {
      const loc = effectiveLocationOf(situation, effect);
      const geom = loc["geometry"] as Geometry | null | undefined;
      return cifsScheduleOf(validity, geom) !== "unsupported";
    },
  });
  if (blocked) return [];

  const allEffects = projectionEffects(situation);
  const { rawSituationId, buckets } = buildCandidateBuckets(situation, allEffects, diagnostics);

  const natureCode = cifsIncidentCodeOf({
    kind: String(situation["kind"] ?? ""),
    type: String(situation["type"] ?? ""),
    ...(typeof situation["subtype"] === "string" ? { subtype: situation["subtype"] } : {}),
  });
  const managementOwned = allEffects.some(({ effect }) =>
    definesManagementNature(situation, effect),
  );
  const parentEvent = parentEventOf(situation);

  const built: BuiltCandidate[] = [];
  const laneClaims: LaneWindowClaim[] = [];

  for (const [bucketIndex, bucket] of buckets.entries()) {
    const active = filterActiveBucketEffects(bucket.effects, at, diagnostics);
    const closures = active.filter(
      (c): c is ProjectionEffect & { effect: Extract<Effect, { kind: "closure" }> } =>
        c.effect.kind === "closure",
    );
    const roadClosures = filterRoadClosures(closures, diagnostics);

    const laneEffects = active.filter(
      (c): c is ProjectionEffect & { effect: Extract<Effect, { kind: "lane_restriction" }> } =>
        c.effect.kind === "lane_restriction",
    );

    // Report other unsupported active effects in the bucket.
    for (const c of active) {
      if (c.effect.kind !== "closure" && c.effect.kind !== "lane_restriction") {
        diagnostics.emit(
          "unsupported_effect",
          "effect",
          "omitted",
          `${diagnostics.effectPath(c.effect)}/kind`,
          `This ${c.effect.kind} effect has no CIFS representation.`,
          c.effect,
        );
      }
    }

    // Record every bucket's lane claim (including all_lanes_open) for cross-bucket overlap checks.
    const bucketGeometry = bucket.location["geometry"] as Geometry | null | undefined;
    const bucketSchedule = cifsScheduleOf(bucket.validity, bucketGeometry);
    if (laneEffects.length > 0 && bucketSchedule !== "unsupported") {
      const probeGeom = serializeGeometryAndDirection(
        bucketGeometry,
        bucket.direction,
        false,
        diagnostics,
        bucket.locationPath,
        bucket.directionPath,
        bucket.anchorEffect,
        false,
      );
      if (probeGeom) {
        const signatures = new Set(laneEffects.map((c) => laneStatementSignature(c.effect)));
        const tz = scheduleTimezoneForGeometry(bucketGeometry) ?? undefined;
        for (const signature of signatures)
          laneClaims.push({
            bucketIndex,
            polyline: probeGeom.polyline,
            direction: probeGeom.direction,
            validity: bucket.validity,
            schedule: bucketSchedule,
            tz,
            signature,
          });
      }
    }

    // Detect conflicting distinct lane_restriction effects in the same bucket (including all_lanes_open).
    if (laneEffects.length > 1) {
      const distinct = new Set(laneEffects.map((c) => effectSemantics(c.effect, c.validity)));
      if (distinct.size > 1) {
        for (const c of laneEffects) {
          diagnostics.emit(
            "conflicting_effects",
            "message",
            "withheld",
            diagnostics.effectPath(c.effect),
            "This CIFS message is withheld: conflicting lane restrictions cannot be collapsed safely.",
            c.effect,
          );
        }
        continue;
      }
    }

    let code: CifsIncidentCode | undefined;
    let isClosure = false;
    let attachLanesEffect: Extract<Effect, { kind: "lane_restriction" }> | undefined;

    if (roadClosures.length > 0) {
      isClosure = true;
      const subtype = closureSubtypeOf(situation);
      code = { type: "ROAD_CLOSED", ...(subtype !== undefined ? { subtype } : {}) };
      for (const c of laneEffects) {
        diagnostics.emit(
          "field_not_exported",
          "field",
          "omitted",
          diagnostics.effectPath(c.effect),
          "CIFS forbids partial lane data on ROAD_CLOSED incidents.",
          c.effect,
        );
      }
    } else {
      const closingLanes = laneEffects.find((c) => isAffirmativeLaneClosure(c.effect));
      if (bucket.isMain) {
        if (natureCode !== null && !managementOwned) {
          code = refineAccidentCode(situation, natureCode);
        } else if (closingLanes !== undefined) {
          code = { type: "HAZARD", subtype: "HAZARD_ON_ROAD_LANE_CLOSED" };
        } else if (natureCode === null && !managementOwned) {
          diagnostics.emit(
            "unsupported_nature",
            "field",
            "omitted",
            "/type",
            "This situation classification has no CIFS incident mapping.",
          );
        }
      } else if (closingLanes !== undefined) {
        code = { type: "HAZARD", subtype: "HAZARD_ON_ROAD_LANE_CLOSED" };
      }
      attachLanesEffect = closingLanes?.effect;
    }

    if (!code) continue;

    // ROAD_CLOSED requires an explicit validity.start (never invent from mutable poll times).
    if (isClosure && bucket.validity.start === undefined) {
      diagnostics.emit(
        "unsupported_timing",
        "message",
        "withheld",
        `${bucket.validityPath}/start`,
        "This CIFS ROAD_CLOSED message is withheld: road closures require an explicit validity.start.",
        bucket.anchorEffect,
      );
      continue;
    }

    const sanitizedId = bucket.rawId;
    if (sanitizedId.length === 0 || codePointLength(sanitizedId) < 3) {
      diagnostics.emit(
        "field_not_exported",
        "message",
        "withheld",
        "/id",
        "This CIFS message is withheld: incident id must be at least 3 code points after XML sanitization.",
        bucket.anchorEffect,
      );
      continue;
    }

    const street = streetOf(bucket.location);
    if (!street) {
      diagnostics.emit(
        "field_not_exported",
        "message",
        "withheld",
        `${bucket.locationPath}/roads`,
        "This CIFS message is withheld: CIFS requires a street name or road ref of at least 2 code points.",
        bucket.anchorEffect,
      );
      continue;
    }

    if (bucketSchedule === "unsupported") {
      diagnostics.emit(
        "unsupported_timing",
        "message",
        "withheld",
        `${bucket.validityPath}/periods`,
        "This CIFS message is withheld: schedule cannot be represented faithfully in CIFS.",
        bucket.anchorEffect,
      );
      continue;
    }

    const serialized = serializeGeometryAndDirection(
      bucketGeometry,
      bucket.direction,
      isClosure,
      diagnostics,
      bucket.locationPath,
      bucket.directionPath,
      bucket.anchorEffect,
    );
    if (!serialized) continue;

    let lanes: CifsLane[] | undefined;
    if (!isClosure && attachLanesEffect !== undefined) {
      const completeLanes =
        serialized.direction === "ONE_DIRECTION"
          ? extractCompleteLanes(attachLanesEffect)
          : undefined;
      if (completeLanes !== undefined) {
        lanes = completeLanes;
      } else {
        diagnostics.emit(
          "field_not_exported",
          "field",
          "omitted",
          diagnostics.effectPath(attachLanesEffect),
          "Partial lane counts, inconsistent totals, or bidirectional/non-contiguous lane data cannot be exported as CIFS <lanes> without fabricating roadside.",
          attachLanesEffect,
        );
      }
    }

    const provenance = situation["provenance"] as CifsRec | undefined;
    const sourceUpdatedAt =
      typeof provenance?.["sourceUpdatedAt"] === "string"
        ? wireTime(provenance["sourceUpdatedAt"])
        : undefined;
    const source = sourceOf(situation);

    const incident: CifsIncident = {
      id: sanitizedId,
      ...(parentEvent !== undefined ? { parent_event: parentEvent } : {}),
      ...(sourceUpdatedAt !== undefined ? { updatetime: sourceUpdatedAt } : {}),
      ...(source !== undefined ? { source } : {}),
      type: code.type,
      ...(code.subtype !== undefined ? { subtype: code.subtype } : {}),
      description: descriptionOf(situation, code),
      street,
      polyline: serialized.polyline,
      direction: serialized.direction,
      ...(lanes !== undefined ? { lanes } : {}),
      ...(bucket.validity.start !== undefined
        ? { starttime: wireTime(bucket.validity.start) }
        : {}),
      ...(bucket.validity.end !== undefined ? { endtime: wireTime(bucket.validity.end) } : {}),
      ...(bucketSchedule !== undefined ? { schedule: bucketSchedule } : {}),
    };

    built.push({ bucketIndex, incident, bucket });
  }

  const conflictedBuckets = findConflictingLaneBuckets(laneClaims);

  const out: InternalIncidentResult[] = [];
  for (const item of built) {
    if (conflictedBuckets.has(item.bucketIndex)) {
      diagnostics.emit(
        "conflicting_effects",
        "message",
        "withheld",
        item.bucket.anchorEffect ? diagnostics.effectPath(item.bucket.anchorEffect) : "/effects",
        "This CIFS message is withheld: overlapping effective windows at the same location and direction state conflicting lane restrictions.",
        item.bucket.anchorEffect,
      );
      continue;
    }
    out.push({
      incident: item.incident,
      isSplit: !item.bucket.isMain,
      rawSituationId,
      ...(item.bucket.splitEffectId !== undefined
        ? { splitEffectId: item.bucket.splitEffectId }
        : {}),
    });
  }

  return out;
}

/**
 * Projects one canonical situation into zero or more CIFS v2 incidents at `at`.
 * Withholds situations or messages whose timing, geometry, direction, vehicle
 * scope, or lane restrictions cannot be represented faithfully in CIFS.
 */
export function cifsIncidentsOf(
  situation: CifsRec,
  at: Date,
  report?: ExportDiagnosticSink,
): CifsIncident[] {
  return cifsIncidentsInternal(situation, at, report).map((r) => r.incident);
}

/**
 * Projects situations to a CIFS v2 JSON feed (`{ timestamp?, incidents }`),
 * evaluated at `at`. Shares the exact same projection as {@link situationsToCifsXml}
 * and guarantees feed-wide incident ID uniqueness after XML sanitization.
 */
export function situationsToCifsJson(
  situations: readonly CifsRec[],
  at: Date = new Date(),
  info?: { timestamp?: string },
  report?: ExportDiagnosticSink,
): CifsFeed {
  const raw = situations.flatMap((situation) => cifsIncidentsInternal(situation, at, report));
  const incidents = disambiguateFeedIds(raw);
  const timestamp = info?.timestamp !== undefined ? wireTime(info.timestamp) : undefined;
  return {
    ...(timestamp !== undefined ? { timestamp } : {}),
    incidents,
  };
}

/**
 * Projects situations to a CIFS v2 XML `<incidents>` document conforming to
 * `cifsv2.xsd`, evaluated at `at`.
 */
export function situationsToCifsXml(
  situations: readonly CifsRec[],
  at: Date = new Date(),
  info?: { timestamp?: string },
  report?: ExportDiagnosticSink,
): string {
  const feed = situationsToCifsJson(situations, at, info, report);
  const root: Record<string, unknown> = {
    ...(feed.timestamp !== undefined ? { "@_timestamp": feed.timestamp } : {}),
    ...(feed.incidents.length > 0 ? { incident: feed.incidents.map(incidentToXml) } : {}),
  };
  return buildXmlDocument({ incidents: root });
}
