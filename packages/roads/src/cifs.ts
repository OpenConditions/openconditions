import { scheduleTimezoneForGeometry } from "@openconditions/core";
import { isXmlObject } from "@openconditions/datex2";
import { recordSkipped } from "@openconditions/ingest-framework";
import type { DirectionRef, Issue, Schedule } from "@openconditions/model";
import { cifsClassification, isCifsType, isValidCifsPair } from "@openconditions/model-roads";
import {
  extractRawIncidents,
  type FieldRead,
  isPlainObject,
  mergeLocationField,
  normalizeSpace,
  type PlainObject,
  parseInformationSource,
  parseParentEventId,
  parseTimestampField,
  readScalarField,
} from "./cifs-fields.js";
import { closureLineIssue, parsePolyline } from "./cifs-geometry.js";
import { parseLanesField } from "./cifs-lanes.js";
import { parseSchedule } from "./cifs-schedule.js";
import type { RoadEvent } from "./model.js";
import { coarseOf } from "./situation/classes.js";
import { text } from "./situation/location.js";
import {
  canonicalSnapshotValue,
  type RoadSnapshotReport,
  reconcileRoadSnapshots,
} from "./snapshot.js";
import type { SourceDescriptor } from "./types.js";

export { scheduleWindowCrossesDst } from "./cifs-schedule.js";

/**
 * Parser for Waze / Google CIFS (Closure and Incident Feed Specification v2)
 * feeds in both XML (`<incidents>`) and JSON (`{ "incidents": [...] }`) wire
 * formats.
 *
 * Every input record is accounted for through {@link parseCifsSnapshot}:
 * structural, identity, envelope, type/subtype-pair, coordinate, malformed-
 * field, and flat-vs-legacy location conflicts fail closed in `report.errors`
 * so a partial or corrupted poll can never be mistaken for an empty feed.
 * `CHIT_CHAT` records are non-road-condition chatter and are accounted as
 * `terminal`.
 */

/**
 * Pure CIFS v2 snapshot reader supporting both XML and JSON encodings.
 * Accounts for every input incident so callers can reconcile across partitions
 * and reject partial or contradictory snapshots.
 */
export function parseCifsSnapshot(
  input: string | Buffer,
  src: SourceDescriptor,
): RoadSnapshotReport {
  const { format, incidents } = extractRawIncidents(input);
  const report: RoadSnapshotReport = { inputCount: incidents.length, records: [], errors: [] };
  const now = new Date().toISOString();

  for (const [index, rawItem] of incidents.entries()) {
    const sourcePath = `incidents[${index}]`;
    let node: PlainObject;
    if (format === "json") {
      if (!isPlainObject(rawItem)) {
        report.errors.push({ code: "invalid_record", id: null, sourcePath });
        continue;
      }
      if (Object.hasOwn(rawItem, "incident")) {
        if (Object.keys(rawItem).length !== 1 || !isPlainObject(rawItem["incident"])) {
          report.errors.push({ code: "invalid_record", id: null, sourcePath });
          continue;
        }
        node = rawItem["incident"];
      } else {
        node = rawItem;
      }
    } else {
      if (!isXmlObject(rawItem)) {
        report.errors.push({ code: "invalid_record", id: null, sourcePath });
        continue;
      }
      node = rawItem;
    }

    const idField: FieldRead =
      format === "xml"
        ? (() => {
            const rawAttr = node["@_id"];
            if (rawAttr === undefined || rawAttr === null) return { state: "absent" };
            if (typeof rawAttr !== "string") return { state: "malformed", raw: rawAttr };
            const t = rawAttr.trim();
            return t.length > 0 ? { state: "ok", value: t } : { state: "absent" };
          })()
        : readScalarField(node, "id", format);
    if (idField.state !== "ok") {
      report.errors.push({ code: "invalid_identity", id: null, sourcePath });
      continue;
    }
    const localId = idField.value;
    const id = `${src.id}:${localId}`;

    const createdField = readScalarField(node, "creationtime", format);
    const updatedField = readScalarField(node, "updatetime", format);
    if (createdField.state === "malformed" || updatedField.state === "malformed") {
      report.errors.push({
        code: "invalid_timestamp",
        id,
        sourcePath: `${sourcePath}.${updatedField.state === "malformed" ? "updatetime" : "creationtime"}`,
      });
      continue;
    }
    const created = parseTimestampField(createdField, src.timeZone);
    const updated = parseTimestampField(updatedField, src.timeZone);
    const sourceUpdatedAt =
      (updated.state === "ok" ? updated.value : undefined) ??
      (created.state === "ok" ? created.value : undefined);

    const base = {
      id,
      version: null,
      versionTime: sourceUpdatedAt ?? null,
      fingerprint: canonicalSnapshotValue(node),
    };

    const typeField = readScalarField(node, "type", format);
    const subtypeField = readScalarField(node, "subtype", format);
    if (typeField.state !== "ok" || !isCifsType(typeField.value)) {
      report.errors.push({ code: "unknown_type", id, sourcePath: `${sourcePath}.type` });
      continue;
    }
    if (subtypeField.state === "malformed") {
      report.errors.push({
        code: "invalid_subtype_pair",
        id,
        sourcePath: `${sourcePath}.subtype`,
      });
      continue;
    }
    const rawType = typeField.value;
    const rawSubtype = subtypeField.state === "ok" ? subtypeField.value : undefined;
    if (rawSubtype !== undefined && !isValidCifsPair(rawType, rawSubtype)) {
      report.errors.push({
        code: "invalid_subtype_pair",
        id,
        sourcePath: `${sourcePath}.subtype`,
      });
      continue;
    }

    if (rawType === "CHIT_CHAT") {
      report.records.push({ ...base, disposition: "terminal" });
      continue;
    }

    const classification = cifsClassification(rawType, rawSubtype);
    if (!classification) {
      report.errors.push({ code: "unknown_type", id, sourcePath: `${sourcePath}.type` });
      continue;
    }

    const rawLocation = node["location"];
    let legacyLocation: PlainObject | undefined;
    if (Object.hasOwn(node, "location") && rawLocation !== undefined && rawLocation !== "") {
      if (!isPlainObject(rawLocation)) {
        report.errors.push({
          code: "invalid_location",
          id,
          sourcePath: `${sourcePath}.location`,
        });
        continue;
      }
      legacyLocation = rawLocation;
    }

    const streetMerged = mergeLocationField(
      readScalarField(node, "street", format),
      legacyLocation ? readScalarField(legacyLocation, "street", format) : { state: "absent" },
    );
    const polylineMerged = mergeLocationField(
      readScalarField(node, "polyline", format),
      legacyLocation ? readScalarField(legacyLocation, "polyline", format) : { state: "absent" },
      normalizeSpace,
    );
    const directionMerged = mergeLocationField(
      readScalarField(node, "direction", format),
      legacyLocation ? readScalarField(legacyLocation, "direction", format) : { state: "absent" },
    );
    const locDescMerged = mergeLocationField(
      readScalarField(node, "location_description", format),
      legacyLocation
        ? readScalarField(legacyLocation, "location_description", format)
        : { state: "absent" },
    );
    if (!streetMerged.ok) {
      report.errors.push({
        code: streetMerged.code === "conflict" ? "conflicting_location" : "invalid_location",
        id,
        sourcePath: `${sourcePath}.street`,
      });
      continue;
    }
    if (!polylineMerged.ok) {
      report.errors.push({
        code: polylineMerged.code === "conflict" ? "conflicting_location" : "invalid_geometry",
        id,
        sourcePath: `${sourcePath}.polyline`,
      });
      continue;
    }
    if (!directionMerged.ok) {
      report.errors.push({
        code: directionMerged.code === "conflict" ? "conflicting_location" : "invalid_direction",
        id,
        sourcePath: `${sourcePath}.direction`,
      });
      continue;
    }
    if (!locDescMerged.ok) {
      report.errors.push({
        code: locDescMerged.code === "conflict" ? "conflicting_location" : "invalid_location",
        id,
        sourcePath: `${sourcePath}.location_description`,
      });
      continue;
    }

    const rawDirection = directionMerged.value;
    if (
      rawDirection !== undefined &&
      rawDirection !== "ONE_DIRECTION" &&
      rawDirection !== "BOTH_DIRECTIONS"
    ) {
      report.errors.push({
        code: "invalid_direction",
        id,
        sourcePath: `${sourcePath}.direction`,
      });
      continue;
    }

    const descriptionField = readScalarField(node, "description", format);
    if (descriptionField.state === "malformed") {
      report.errors.push({
        code: "invalid_record",
        id,
        sourcePath: `${sourcePath}.description`,
      });
      continue;
    }
    const sourceParsed = parseInformationSource(node, format);
    if (!sourceParsed.ok) {
      report.errors.push({
        code: "invalid_source",
        id,
        sourcePath: `${sourcePath}.source`,
      });
      continue;
    }
    const parentEventField = parseParentEventId(node, format);
    if (parentEventField.state === "malformed") {
      report.errors.push({
        code: "invalid_record",
        id,
        sourcePath: `${sourcePath}.parent_event`,
      });
      continue;
    }

    const poly = parsePolyline(polylineMerged.value);
    if (poly.kind === "empty") {
      recordSkipped(src.id, "no_geometry", 1);
      report.records.push({ ...base, disposition: "unlocatable" });
      continue;
    }
    if (poly.kind === "invalid") {
      report.errors.push({
        code: "invalid_geometry",
        id,
        sourcePath: `${sourcePath}.polyline`,
      });
      continue;
    }
    const geometry = poly.geometry;

    let directionRef: DirectionRef;
    if (rawDirection === "BOTH_DIRECTIONS") {
      directionRef = { value: "both", basis: "text", text: "BOTH_DIRECTIONS" };
    } else if (geometry.type === "LineString") {
      // Per Waze CIFS spec, an ordered polyline with ONE_DIRECTION or omitted
      // direction affects one direction in coordinate order.
      directionRef = { value: "positive", basis: "geometry" };
    } else if (rawDirection === "ONE_DIRECTION") {
      // Preserve single-direction constraint on a point without widening to both ways.
      directionRef = { value: "positive", basis: "unknown", text: "ONE_DIRECTION" };
    } else {
      directionRef = { value: "unknown", basis: "unknown" };
    }

    const startParsed = parseTimestampField(
      readScalarField(node, "starttime", format),
      src.timeZone,
    );
    const endParsed = parseTimestampField(readScalarField(node, "endtime", format), src.timeZone);

    let validityStatus: "unknown" | undefined;
    let statusIssue: Issue | undefined;
    const effectIssues: Issue[] = [];

    const recordTimingIssue = (issue: Issue) => {
      validityStatus = "unknown";
      if (!statusIssue) statusIssue = issue;
      else effectIssues.push(issue);
    };

    if (startParsed.state === "invalid") {
      recordTimingIssue({
        code: "invalid_window",
        sourcePath: "starttime",
        sourceText: startParsed.raw,
      });
    }
    if (endParsed.state === "invalid") {
      recordTimingIssue({
        code: "invalid_window",
        sourcePath: "endtime",
        sourceText: endParsed.raw,
      });
    }
    const validFrom = startParsed.state === "ok" ? startParsed.value : undefined;
    let validTo = endParsed.state === "ok" ? endParsed.value : undefined;
    if (
      validFrom !== undefined &&
      validTo !== undefined &&
      Date.parse(validTo) < Date.parse(validFrom)
    ) {
      recordTimingIssue({
        code: "invalid_window",
        sourcePath: "endtime",
        sourceText: `${validFrom}..${validTo}`,
      });
      validTo = undefined;
    }

    const isClosure = rawType === "ROAD_CLOSED";
    if (isClosure && validFrom === undefined && startParsed.state === "absent") {
      // Waze requires starttime for closures; never route an unbounded closure without one.
      recordTimingIssue({
        code: "invalid_window",
        sourcePath: "starttime",
        sourceText: "missing starttime on ROAD_CLOSED",
      });
    }

    const scheduleTz = src.timeZone ?? scheduleTimezoneForGeometry(geometry);
    const scheduleResult = parseSchedule(node, scheduleTz, validFrom, validTo);
    let schedule: Schedule[] | undefined;
    if (scheduleResult.present) {
      if (scheduleResult.issue) {
        recordTimingIssue(scheduleResult.issue);
      } else {
        schedule = scheduleResult.schedules;
      }
    }

    if (isClosure) {
      if (geometry.type === "Point") {
        // Retain single-point closures as evidence while withholding them from routing.
        effectIssues.push({
          code: "invalid_value",
          sourcePath: "polyline",
          sourceText: "single-point closure",
        });
      } else {
        const lineIssue = closureLineIssue(geometry.coordinates);
        if (lineIssue) effectIssues.push(lineIssue);
      }
    }

    const isSingleDirectionLine =
      geometry.type === "LineString" && rawDirection !== "BOTH_DIRECTIONS";
    const laneData = parseLanesField(node, rawType, isSingleDirectionLine, format);
    effectIssues.push(...laneData.issues);

    const description = descriptionField.state === "ok" ? descriptionField.value : undefined;
    const street = streetMerged.value;
    const locDesc = locDescMerged.value;
    const informationSource = sourceParsed.value;
    const parentEventId = parentEventField.state === "ok" ? parentEventField.value : undefined;

    const severity: RoadEvent["severity"] =
      rawSubtype === "ACCIDENT_MAJOR"
        ? "high"
        : rawSubtype === "ACCIDENT_MINOR"
          ? "low"
          : "unknown";
    const severitySource: RoadEvent["severitySource"] =
      rawSubtype === "ACCIDENT_MAJOR" || rawSubtype === "ACCIDENT_MINOR" ? "assessed" : "derived";

    const comments = locDesc
      ? [{ type: "public" as const, text: [{ lang: "und", text: locDesc }] }]
      : undefined;

    const event: RoadEvent = {
      id,
      source: src.id,
      sourceFormat: "cifs",
      domain: "roads",
      kind: "event",
      ...coarseOf(classification),
      subtype: rawSubtype ?? rawType,
      severity,
      severitySource,
      status: "active",
      geometry,
      directionRef,
      roads: street ? [{ name: street }] : [],
      headline: description ?? street ?? rawSubtype ?? rawType,
      ...(description !== undefined ? { description } : {}),
      ...(validFrom !== undefined ? { validFrom } : {}),
      ...(validTo !== undefined ? { validTo } : {}),
      ...(schedule !== undefined ? { schedule } : {}),
      ...(isClosure ? { roadState: "closed" as const } : {}),
      ...(laneData.lanesAffected !== undefined ? { lanesAffected: laneData.lanesAffected } : {}),
      situation: {
        classification,
        headlineFromSource: false,
        ...(description !== undefined ? { description: text(description) } : {}),
        ...(comments !== undefined ? { comments } : {}),
        ...(sourceUpdatedAt !== undefined ? { sourceUpdatedAt } : {}),
        ...(informationSource !== undefined ? { informationSource } : {}),
        ...(parentEventId !== undefined
          ? { externalIds: [{ scheme: "cifs:parent_event", id: parentEventId }] }
          : {}),
        ...(validityStatus !== undefined ? { validityStatus } : {}),
        ...(statusIssue !== undefined ? { statusIssue } : {}),
        ...(effectIssues.length > 0 ? { effectIssues } : {}),
      },
      sourceRaw: node,
      origin: {
        kind: "feed",
        attribution: { provider: src.attribution, license: src.license, url: src.licenseUrl },
      },
      dataUpdatedAt: sourceUpdatedAt ?? now,
      fetchedAt: now,
      isStale: false,
    };

    report.records.push({ ...base, disposition: "accepted", event });
  }

  return report;
}

/**
 * Convenience parser returning reconciled CIFS {@link RoadEvent} records.
 * Unknown identities, malformed records, and conflicting duplicates throw.
 */
export function parseCifs(input: string | Buffer, src: SourceDescriptor): RoadEvent[] {
  return reconcileRoadSnapshots([parseCifsSnapshot(input, src)]).observations as RoadEvent[];
}
