import { coreLog, normaliseSeverity } from "@openconditions/core";
import {
  detectReprojector,
  elementType,
  getXmlAttribute,
  getXmlChild,
  getXmlChildren,
  getXmlChildText,
  parseXmlDocument,
  recId,
  xmlNodeToArray,
} from "@openconditions/datex2";
import {
  accountFor,
  type RecordSkipReason,
  recordSkipped,
  reprojectorFor,
} from "@openconditions/ingest-framework/importer";
import {
  datexClassification,
  datexDiscriminator,
  parseRestrictionInstant,
  toRestrictionInstant,
} from "@openconditions/model-roads";
import {
  DATEX_COARSE,
  extractDatexTextFields,
  RECORD_CLASSES,
  unreadValuesOf,
} from "./datex-classification.js";
import {
  CONSTRICTION,
  capacityRemainingOf,
  confidenceOf,
  constrictionOf,
  datexLifecycle,
  delayDescriptionOf,
  dimensionRestrictionsOf,
  informationSourceOf,
  lanesOf,
  legacyRestrictionsOf,
  measureOf,
  RESTRICTION_CONTRACT_SOURCES,
  relatedRefsOf,
  restrictionDetailsFor,
  roadStateOf,
  roadworksOf,
  speedLimitOf,
  subtypeOf,
  workZoneTypeOf,
} from "./datex-effects.js";
import { detourGeometryOf } from "./datex-geometry.js";
import {
  collectOpenLr,
  createGeometryStats,
  directionOf,
  externalRefsOf,
  logGeometryStats,
  resolveRecordGeometry,
  restrictionDirectionOf,
  roadsOf,
} from "./datex-location.js";
import { datexApplicabilityVehicles } from "./datex-restrictions.js";
import { resolveDatexSchedules } from "./datex-schedule.js";
import {
  datexModelVersion,
  leafNumber,
  listSituationRecords,
  READ_MODEL_VERSIONS,
  recordBody,
  text,
} from "./datex-xml.js";
import { skipEvent } from "./event-skips.js";
import { feedOrigin } from "./feed-origin.js";
import type { RoadEvent, UnresolvedRoadEvent } from "./model.js";
import { coarseOf, coarseType } from "./situation/classes.js";
import { entryOf } from "./situation/location.js";
import {
  canonicalSnapshotValue,
  compareSnapshotRank,
  endSaidOver,
  type RoadSnapshotRecord,
  type RoadSnapshotReport,
  snapshotFingerprint,
} from "./snapshot.js";
import type { SourceDescriptor } from "./types.js";

/**
 * Parse a DATEX II SituationPublication XML document (v2 or v3) and return
 * an array of RoadEvent or UnresolvedRoadEvent observations.
 *
 * Records with coordinate geometry are returned as RoadEvent (geometry
 * present). Records with an OpenLR binary location but no coordinate geometry
 * are returned as UnresolvedRoadEvent (geometry absent, externalRefs.openlr
 * set); the ingest resolve stage will either fill geometry or drop them.
 * Records with neither geometry nor OpenLR are skipped entirely.
 *
 * Unresolved markers bypass deduplication (which requires coordinate geometry)
 * and are appended after the deduped set.
 */
interface DatexParseResult {
  withGeom: RoadEvent[];
  unresolved: UnresolvedRoadEvent[];
  records: RoadSnapshotRecord[];
  errors: RoadSnapshotReport["errors"];
  inputCount: number;
}

function parseDatexInternal(
  input: string | Buffer,
  src: SourceDescriptor,
  strictMetadata = false,
): DatexParseResult {
  const doc = parseXmlDocument(input, {
    removeNSPrefix: true,
    ignoreAttributes: false,
    isArray: (n) => n === "situation" || n === "situationRecord" || n === "value",
  });

  // Feeds whose GML geometry is a projected national grid (e.g. Flanders
  // EPSG:31370) declare it via srsName; reproject those to WGS84. A feed that
  // uses a grid but declares nothing can say so on its descriptor instead.
  const reproject = detectReprojector(input) ?? reprojectorFor(src.srsName) ?? null;
  // Some publishers emit GML posList in "lon lat" order (e.g. Trafikverket),
  // opposite the DATEX/WGS84 "lat lon" default.
  const lonFirst = src.posListLonLat ?? false;

  const sourceRecords = listSituationRecords(doc);
  const withGeom: RoadEvent[] = [];
  const unresolved: UnresolvedRoadEvent[] = [];
  const records: RoadSnapshotRecord[] = [];
  const errors: RoadSnapshotReport["errors"] = [];

  if (sourceRecords === undefined) throw new Error("the document holds no SituationPublication");

  // A DATEX version this parser was not written against (v1, or a future
  // major) shares element names with v2 and v3 but not their meaning. It is
  // refused rather than read as the publisher withdrawing everything.
  const modelVersion = datexModelVersion(input);
  if (modelVersion !== undefined && !READ_MODEL_VERSIONS.has(modelVersion)) {
    if (!strictMetadata) throw new Error(`DATEX II ${modelVersion} is not read`);
    errors.push({ code: "unsupported_version", id: null, sourcePath: "modelBaseVersion" });
    return { withGeom, unresolved, records, errors, inputCount: sourceRecords.length };
  }
  accountFor(input);

  const geometryStats = createGeometryStats();

  for (const {
    rec: rawRec,
    situationSeverity,
    situationId,
    publicationTime,
    relatedSituations,
  } of sourceRecords) {
    const { body: rec, className } = recordBody(rawRec);
    const recordId = recId(rec);
    const prefixedId = `${src.id}:${recordId}`;
    // Publishers place the record version either in a child element or, as NDW
    // does, in the `version` attribute of situationRecord itself.
    const rawRecordVersion =
      getXmlChildText(rec, "situationRecordVersion") ?? getXmlAttribute(rec, "version");
    const sourceVersion = rawRecordVersion === undefined ? Number.NaN : Number(rawRecordVersion);
    const version =
      rawRecordVersion?.trim() !== "" && Number.isSafeInteger(sourceVersion) && sourceVersion >= 0
        ? sourceVersion
        : null;
    const rawVersionTime = text(rec["situationRecordVersionTime"]) ?? null;
    const versionTime =
      rawVersionTime !== null && parseRestrictionInstant(rawVersionTime) !== null
        ? rawVersionTime
        : null;
    if (!recordId) {
      const sourcePath = "situationRecord";
      if (strictMetadata)
        errors.push({ code: "missing_identity", id: null, sourcePath, situationId });
      else skipEvent(src.id, "malformed", undefined, situationId);
      continue;
    }

    const validity = getXmlChild(rec, "validity") ?? {};
    const timeSpec = getXmlChild(validity, "validityTimeSpecification");
    const lifecycle = datexLifecycle(validity);
    const status = lifecycle.status;
    const dataUpdatedAt = versionTime ?? toRestrictionInstant(publicationTime);
    const leaveOut = (disposition: "terminal" | "unlocatable", content: unknown) =>
      records.push({
        id: prefixedId,
        version,
        versionTime,
        fingerprint: canonicalSnapshotValue(content),
        disposition,
        situationId,
      });
    const over = () => leaveOut("terminal", { id: prefixedId, status, version, versionTime });
    if (strictMetadata) {
      // One that is over needs nothing else that can be read.
      if (status !== "active") {
        over();
        continue;
      }
      const invalidField = [
        ["situationRecordVersionTime", rawVersionTime],
        ["publicationTime", publicationTime],
        [
          "validity.validityTimeSpecification.overallStartTime",
          text(timeSpec?.["overallStartTime"]),
        ],
        ["validity.validityTimeSpecification.overallEndTime", text(timeSpec?.["overallEndTime"])],
      ].find(([, value]) => value != null && parseRestrictionInstant(value) === null);
      const start = parseRestrictionInstant(text(timeSpec?.["overallStartTime"]));
      const end = parseRestrictionInstant(text(timeSpec?.["overallEndTime"]));
      const error =
        rawRecordVersion !== undefined && version === null
          ? { code: "invalid_version", sourcePath: "situationRecord.version" }
          : invalidField
            ? { code: "invalid_timestamp", sourcePath: `situationRecord.${invalidField[0]}` }
            : dataUpdatedAt === null
              ? { code: "missing_update_time", sourcePath: "situationRecord" }
              : start !== null && end !== null && end < start
                ? {
                    code: "invalid_window",
                    sourcePath: "situationRecord.validity.validityTimeSpecification",
                  }
                : null;
      if (error) {
        errors.push({ ...error, id: prefixedId, version, versionTime, situationId });
        continue;
      }
    }

    const recordUnlocatable = (reason: RecordSkipReason) => {
      if (status !== "active") return over();
      skipEvent(src.id, reason, recordId, situationId);
      return leaveOut("unlocatable", rec);
    };

    // The record class says what the record is. Without one (`SituationRecord`
    // is abstract) the record breaks the schema; one neither version defines
    // is a type this parser cannot read. Either is dropped and counted, never
    // published as an unclassified "other". In a complete snapshot it is held
    // like an unplaceable record, so its situation is not ended.
    const recType = elementType(rec) || className || "";
    if (!RECORD_CLASSES.has(recType)) {
      recordUnlocatable(recType === "" ? "malformed" : "unknown_type");
      continue;
    }

    const roads = roadsOf(rec);
    const { geometry, locationTable } = resolveRecordGeometry(
      rec,
      roads,
      reproject,
      lonFirst,
      geometryStats,
    );
    const openlr = !geometry ? collectOpenLr(rec) : undefined;

    if (!geometry && !openlr) {
      geometryStats.skippedAlertCOnly++;
      // A valid record we cannot place is accounted for, never fabricated at a
      // centroid and never mistaken for a withdrawal upstream.
      recordUnlocatable("no_geometry");
      continue;
    }

    const discriminator = datexDiscriminator(recType);
    const classification = datexClassification(
      recType,
      discriminator === undefined
        ? []
        : xmlNodeToArray(rec[discriminator])
            .map(text)
            .filter((v): v is string => v !== undefined),
      getXmlChildren(rec, "cause")
        .map((cause) => getXmlChildText(cause, "causeType"))
        .filter((v): v is string => v !== undefined),
    );
    // A management record that declares a full road closure is a closure, even
    // when the publisher's record id or headline names something narrower; one
    // that declares two-way traffic sharing a carriageway is a contraflow.
    const managementType = getXmlChildText(rec, "roadOrCarriagewayOrLaneManagementType");
    const { type, category, isPlanned } =
      managementType === "roadClosed"
        ? coarseType("road_closure")
        : managementType === "contraflow"
          ? coarseType("contraflow")
          : (entryOf(DATEX_COARSE, recType) ?? coarseOf(classification));
    // A management type declares the road's state; an unplanned event's
    // constriction says it where no management type does.
    const declaredState = roadStateOf(rec);
    const constriction =
      declaredState === undefined ? entryOf(CONSTRICTION, constrictionOf(rec)) : undefined;
    const closureScope =
      managementType === "carriagewayClosures" ? "carriageway" : constriction?.scope;
    const measure = measureOf(rec);
    const informationSource = informationSourceOf(rec);

    const severity =
      situationSeverity || text(rec["overallSeverity"]) || text(rec["severity"]) || "";
    const normalised = normaliseSeverity(severity, { format: "datex2" });
    // A safety-related message with no declared severity is at least medium.
    const safetyRelated = getXmlChildText(rec, "safetyRelatedMessage") === "true";
    const severityFields =
      normalised.severity === "unknown" && safetyRelated
        ? {
            severity: "unknown" as const,
            severitySource: "derived" as const,
            severityFloor: "medium" as const,
          }
        : normalised;

    const textFields = extractDatexTextFields(rec, type);
    const sourceDirection = restrictionDirectionOf(rec);
    const schedules = resolveDatexSchedules(
      validity,
      timeSpec,
      geometry,
      versionTime ?? dataUpdatedAt,
    );
    const effectIssues = [...measure.effectIssues, ...schedules.scheduleIssues];
    const restrictionDetails = restrictionDetailsFor(rec, src, {
      recordId,
      recordVersion: rawRecordVersion ?? null,
      sourceUpdatedAt: versionTime,
      validFrom: schedules.rawStart ?? null,
      validTo: schedules.overrunEnd === undefined ? (schedules.rawEnd ?? null) : null,
      direction: sourceDirection.direction,
      locationDescription: roads[0]?.name ?? roads[0]?.ref ?? null,
      sourceLocationRefs: sourceDirection.sourceLocationRefs,
      ...(schedules.restrictionSchedule ? { schedule: schedules.restrictionSchedule } : {}),
      issues: [
        ...sourceDirection.issues,
        ...(schedules.droppedScheduleFields.length > 0
          ? [
              {
                code: "unsupported_schedule" as const,
                factId: null,
                sourcePath: "situationRecord.validity.validityTimeSpecification",
                sourceTokens: { unsupportedFields: schedules.droppedScheduleFields },
              },
            ]
          : []),
      ],
    });

    const shared = {
      id: `${src.id}:${recId(rec)}`,
      source: src.id,
      sourceFormat: "datex2" as const,
      domain: "roads" as const,
      kind: "event" as const,
      situation: {
        ...(classification !== undefined ? { classification } : {}),
        ...(versionTime !== null ? { sourceUpdatedAt: versionTime } : {}),
        ...(textFields.sourceHeadline === undefined ? { headlineFromSource: false as const } : {}),
        ...(textFields.sourceHeadline !== undefined && textFields.headlineAll
          ? { headline: textFields.headlineAll }
          : {}),
        ...(textFields.descriptionText !== undefined && textFields.descriptionAll
          ? { description: textFields.descriptionAll }
          : {}),
        ...(textFields.otherComments.length > 0 ? { comments: textFields.otherComments } : {}),
        ...(severity.trim() ? { severityRaw: severity.trim() } : {}),
        ...(lifecycle.validityStatus !== undefined
          ? { validityStatus: lifecycle.validityStatus }
          : {}),
        ...(lifecycle.statusIssue !== undefined ? { statusIssue: lifecycle.statusIssue } : {}),
        ...(measure.actionStatus !== undefined ? { actionStatus: measure.actionStatus } : {}),
        ...(effectIssues.length > 0 ? { effectIssues } : {}),
        ...(measure.compliance !== undefined ? { compliance: measure.compliance } : {}),
        ...(measure.trafficTypes !== undefined ? { trafficTypes: measure.trafficTypes } : {}),
        ...(measure.trafficDirections !== undefined
          ? { trafficDirections: measure.trafficDirections }
          : {}),
        ...(informationSource !== undefined ? { informationSource } : {}),
        ...(closureScope !== undefined ? { closureScope } : {}),
        ...(schedules.overrunEnd !== undefined ? { estimatedEnd: schedules.overrunEnd } : {}),
      },
      ...(situationId ? { situationId } : {}),
      type,
      subtype: subtypeOf(rec, recType) ?? recType,
      category,
      isPlanned,
      ...severityFields,
      confidence: confidenceOf(rec),
      status,
      directionRef: directionOf(rec),
      roads,
      roadState: declaredState ?? constriction?.roadState,
      lanesAffected: lanesOf(rec),
      speedLimitKph: speedLimitOf(rec),
      restrictions: RESTRICTION_CONTRACT_SOURCES.has(src.id)
        ? legacyRestrictionsOf(restrictionDetails)
        : dimensionRestrictionsOf(rec),
      // A vehicle involved in the incident need not be subject to the measure.
      vehiclesAffected: datexApplicabilityVehicles(rec),
      ...(restrictionDetails ? { restrictionDetails } : {}),
      detour: textFields.detour,
      detourGeometry: detourGeometryOf(rec, reproject, lonFirst),
      delaySeconds: leafNumber(rec, "delayTimeValue"),
      ...delayDescriptionOf(rec),
      queueLengthMeters: leafNumber(rec, "queueLength"),
      capacityRemainingPct: capacityRemainingOf(rec),
      workZoneType: workZoneTypeOf(rec),
      roadworks: roadworksOf(rec),
      relatedIds: relatedRefsOf(rec, relatedSituations),
      sourceRaw: {
        ...rec,
        ...(versionTime === null && dataUpdatedAt !== null
          ? { observationTimestampBasis: { sourcePath: "publicationTime", value: dataUpdatedAt } }
          : {}),
      },
      headline: textFields.headlineText,
      description: textFields.descriptionText,
      validFrom: schedules.rawStart ?? null,
      validTo: schedules.overrunEnd === undefined ? (schedules.rawEnd ?? null) : null,
      origin: feedOrigin(src),
      dataUpdatedAt: dataUpdatedAt ?? new Date().toISOString(),
      fetchedAt: new Date().toISOString(),
      isStale: false,
    };

    let observation: RoadEvent | UnresolvedRoadEvent;
    if (geometry) {
      const located: RoadEvent = {
        ...shared,
        geometry,
        // Local schedule times are stamped with the zone of the closure's
        // location (resolved from geometry), so the recurrence is unambiguous.
        schedule: schedules.periods,
        scheduleExceptions: schedules.exceptions,
        externalRefs: externalRefsOf(rec),
        ...(locationTable ? { locationTable } : {}),
        ...(locationTable?.ref === "VILD" ? { fuzziness: "low_res" as const } : {}),
      };
      withGeom.push(located);
      observation = located;
    } else if (openlr !== undefined) {
      const pending: UnresolvedRoadEvent = {
        ...shared,
        geometry: undefined,
        externalRefs: { ...externalRefsOf(rec), openlr },
      };
      unresolved.push(pending);
      observation = pending;
    } else {
      continue;
    }

    recordSkipped(src.id, "unknown_value", unreadValuesOf(rec, recType, severity));
    records.push({
      id: prefixedId,
      version,
      versionTime,
      fingerprint: snapshotFingerprint(observation),
      disposition: "accepted",
      situationId,
      event: observation,
    });
  }

  logGeometryStats(src.id, geometryStats);

  // Unresolved OpenLR markers (no geometry yet) are appended after the located
  // set and resolved to geometry by the ingest resolve stage.
  return { withGeom, unresolved, records, errors, inputCount: sourceRecords.length };
}

/**
 * Parse a DATEX II SituationPublication and return its observations.
 *
 * Records are collapsed by their own `situationRecord` identity, not by
 * proximity: two distinct records in one situation are two facts, and merging
 * co-located ones would silently drop a published record.
 */
export function parseDatexSituations(
  input: string | Buffer,
  src: SourceDescriptor,
): (RoadEvent | UnresolvedRoadEvent)[] {
  const parsed = parseDatexInternal(input, src);
  const best = newestOf(parsed.records);
  endSaidOver(src.id, [], [...best.values()]);
  return collapseByIdentity<RoadEvent | UnresolvedRoadEvent>(
    [...parsed.withGeom, ...parsed.unresolved],
    best,
  );
}

/** The highest-ranked record of each source identity. */
function newestOf(records: readonly RoadSnapshotRecord[]): Map<string, RoadSnapshotRecord> {
  const best = new Map<string, RoadSnapshotRecord>();
  for (const record of records) {
    const existing = best.get(record.id);
    if (existing === undefined || compareSnapshotRank(record, existing) > 0)
      best.set(record.id, record);
  }
  return best;
}

/**
 * Keep one event per source identity, preserving first-seen order so existing
 * consumers see a stable sequence. The retained revision is the highest-ranked
 * one the reporting path would also select.
 */
function collapseByIdentity<T extends { id: string }>(
  events: T[],
  best: ReadonlyMap<string, RoadSnapshotRecord>,
): T[] {
  const emitted = new Set<string>();
  const out: T[] = [];
  for (const event of events) {
    if (emitted.has(event.id)) continue;
    const winner = best.get(event.id);
    emitted.add(event.id);
    if (winner?.event) out.push(winner.event as unknown as T);
  }
  return out;
}

/**
 * Account for every record of one DATEX partition, reporting rather than
 * suppressing errors.
 */
export function parseDatexSnapshot(
  input: string | Buffer,
  src: SourceDescriptor,
): RoadSnapshotReport {
  try {
    const parsed = parseDatexInternal(input, src, true);
    return { inputCount: parsed.inputCount, records: parsed.records, errors: parsed.errors };
  } catch (err) {
    coreLog.warn(`[datex] ${src.id}: unreadable snapshot envelope:`, err);
    return {
      inputCount: 0,
      records: [],
      errors: [{ code: "invalid_envelope", id: null, sourcePath: "$" }],
    };
  }
}
