import type { GeoJsonGeometry, Severity } from "@openconditions/core";
import { coreLog, deriveSeverity, orderedLine } from "@openconditions/core";
import { accountFor, jsonOf, recordSkipped } from "@openconditions/ingest-framework/importer";
import {
  DIGITRAFFIC_SITUATIONS,
  digitrafficClassification,
  parseRestrictionInstant,
  toRestrictionInstant,
} from "@openconditions/model-roads";
import { type LngLat, polylineLengthM } from "@openconditions/road-network";

import {
  matchesTravelLine,
  orderWorkSections,
  outsideFinlandPoint,
} from "./digitraffic-location.js";
import { digitrafficRestrictionDetails } from "./digitraffic-restrictions.js";
import { normalizeDtToken } from "./digitraffic-token.js";
import { feedOrigin } from "./feed-origin.js";
import type { Restriction, RoadEvent, RoadEventType, RoadRef, SituationHints } from "./model.js";
import { coarseOf, coarseType } from "./situation/classes.js";
import { usableGeometry } from "./situation/location.js";
import {
  canonicalSnapshotValue,
  type RoadSnapshotRecord,
  type RoadSnapshotReport,
  reconcileRoadSnapshots,
  snapshotFingerprint,
  withEnvelope,
} from "./snapshot.js";
import type { SourceDescriptor } from "./types.js";

/**
 * The coarse types Digitraffic messages have always had where their
 * classification reads differently: a general announcement, which names no
 * nature, warns; an exempted (oversize, permit-bound) transport stays an
 * authority matter. Every other message's coarse type follows its
 * classification.
 */
const DT_COARSE: Readonly<Record<string, RoadEventType>> = {
  GENERAL: "hazard",
  EXEMPTED_TRANSPORT: "authority",
};

interface DigitrafficTimeAndDuration {
  startTime?: unknown;
  endTime?: unknown;
}

interface DigitrafficAnnouncement {
  title?: unknown;
  timeAndDuration?: DigitrafficTimeAndDuration;
  [key: string]: unknown;
}

interface DigitrafficProperties {
  situationId?: unknown;
  situationType?: unknown;
  trafficAnnouncementType?: unknown;
  announcements?: unknown;
  dataUpdatedTime?: unknown;
  releaseTime?: unknown;
  [key: string]: unknown;
}

interface DigitrafficFeature {
  geometry?: unknown;
  properties?: DigitrafficProperties;
  [key: string]: unknown;
}

interface DigitrafficFeatureCollection {
  type?: unknown;
  features?: unknown;
  [key: string]: unknown;
}

function coerceString(v: unknown): string | null {
  return typeof v === "string" && v.trim() !== "" ? v.trim() : null;
}

function firstAnnouncement(announcements: unknown): DigitrafficAnnouncement | null {
  if (!Array.isArray(announcements) || announcements.length === 0) return null;
  const first = announcements[0];
  return first && typeof first === "object" ? (first as DigitrafficAnnouncement) : null;
}

interface DigitrafficPrimaryPoint {
  roadName?: unknown;
  roadAddress?: { road?: unknown; roadSection?: unknown; distance?: unknown };
}

interface DtWorkType {
  type?: unknown;
}

interface DtRestriction {
  type?: unknown;
  restriction?: {
    quantity?: unknown;
    unit?: unknown;
    timeAndDuration?: DigitrafficTimeAndDuration;
  };
}

interface DtRoadWorkPhase {
  location?: unknown;
  timeAndDuration?: DigitrafficTimeAndDuration;
  locationDetails?: unknown;
  locationOpenLr?: unknown;
  restrictionsLiftable?: unknown;
  severity?: unknown;
  workTypes?: DtWorkType[];
  restrictions?: DtRestriction[];
  comment?: unknown;
}

// Restriction-type groupings → canonical roadState (worst wins).
// INTERMITTENT_SHORT_TERM_CLOSURE cannot establish a full-window closure.
const DT_CLOSED = new Set(["ROAD_CLOSED", "SINGLE_CARRIAGEWAY_CLOSED"]);
const DT_SOME = new Set(["SINGLE_LANE_CLOSED", "MULTIPLE_LANES_CLOSED"]);

function restrictionTypes(ann: DigitrafficAnnouncement | null): Set<string> {
  const types = new Set<string>();
  for (const p of roadWorkPhases(ann)) {
    for (const r of p.restrictions ?? []) {
      // v1 published SINGLE_LANE_CLOSED, v2 publishes "single lane closed".
      if (typeof r?.type === "string") types.add(normalizeDtToken(r.type));
    }
  }
  return types;
}

function roadStateFromPhases(
  ann: DigitrafficAnnouncement | null,
): RoadEvent["roadState"] | undefined {
  const t = restrictionTypes(ann);
  if ([...t].some((x) => DT_CLOSED.has(x))) return "closed";
  if ([...t].some((x) => DT_SOME.has(x))) return "some_lanes_closed";
  if (t.has("SINGLE_ALTERNATE_LINE_TRAFFIC")) return "single_lane_alternating";
  return undefined;
}

function speedLimitFromPhases(ann: DigitrafficAnnouncement | null): number | undefined {
  let min: number | undefined;
  for (const p of roadWorkPhases(ann)) {
    for (const r of p.restrictions ?? []) {
      const type = typeof r?.type === "string" ? normalizeDtToken(r.type) : "";
      if (type === "SPEED_LIMIT" && typeof r.restriction?.quantity === "number") {
        min = min == null ? r.restriction.quantity : Math.min(min, r.restriction.quantity);
      }
    }
  }
  return min;
}

type VerifiedPhase = Extract<SituationHints["phaseSpeed"], object>;
type LaneImpact = VerifiedPhase["laneImpacts"][number];

// The announcement may repeat these controls in Finnish. Accept a summary
// only if the structured restriction in this same phase accounts for it.
const LANE_CONTROLS = new Map<string, { impact: LaneImpact; summary: string }>([
  ["NARROW_LANES", { impact: "narrowed", summary: "Ajokaistoja on kavennettu" }],
  [
    "TRAFFIC_LIGHTS",
    { impact: "temporary_traffic_signal", summary: "Paikalla tilapäinen liikennevalo-ohjaus" },
  ],
  [
    "SINGLE_ALTERNATE_LINE_TRAFFIC",
    { impact: "alternating_one_way", summary: "Liikenne ohjataan vuorotellen tapahtumapaikan ohi" },
  ],
  [
    "SINGLE_LANE_CLOSED",
    { impact: "some_lanes_closed", summary: "Ajokaista suljettu liikenteeltä" },
  ],
]);

interface PhaseRoadAddress {
  direction?: unknown;
  directionDescription?: unknown;
  primaryPoint?: DigitrafficPrimaryPoint;
  secondaryPoint?: DigitrafficPrimaryPoint;
}

function roadAddress(point?: DigitrafficPrimaryPoint) {
  const address = point?.roadAddress;
  if (!address) return undefined;
  const { road, roadSection, distance } = address;
  if (
    typeof road !== "number" ||
    !Number.isSafeInteger(road) ||
    road <= 0 ||
    typeof roadSection !== "number" ||
    !Number.isSafeInteger(roadSection) ||
    roadSection <= 0 ||
    typeof distance !== "number" ||
    !Number.isFinite(distance) ||
    distance < 0
  )
    return undefined;
  return { road, roadSection, distance };
}

function compatibleOpenLr(parent: unknown, phase: unknown, road: PhaseRoadAddress): boolean {
  if (phase === undefined) return parent === undefined;
  if (!phase || typeof phase !== "object" || !("binary" in phase)) return false;
  if (parent !== undefined && canonicalSnapshotValue(parent) !== canonicalSnapshotValue(phase))
    return false;
  const misplaced = outsideFinlandPoint(phase.binary);
  if (parent === undefined || misplaced) {
    // A phase-only line or plausible point could narrow the scope. Ignore
    // only a demonstrably misplaced point when the two matching addresses
    // independently identify a stretch of the same road.
    const a = roadAddress(road.primaryPoint);
    const b = roadAddress(road.secondaryPoint);
    return (
      Object.keys(phase).length === 1 &&
      misplaced &&
      !!a &&
      !!b &&
      a.road === b.road &&
      (a.roadSection !== b.roadSection || a.distance !== b.distance)
    );
  }
  return Object.entries(phase).every(
    ([key, value]) =>
      (key === "binary" || key === "secondaryBinary") && coerceString(value) !== null,
  );
}

/** Both directions need no orientation. A single direction requires the
 * same road and an independent line reference in the expected order. */
function phaseTravel(
  road: PhaseRoadAddress,
  ref: unknown,
  line: LngLat[],
  lengthM: number,
): VerifiedPhase["travel"] | "unresolved" {
  const direction = coerceString(road.direction)?.toLowerCase();
  if (direction === "both" && !coerceString(road.directionDescription)) return undefined;
  if (direction !== "pos" && direction !== "neg") return "unresolved";
  const a = roadAddress(road.primaryPoint);
  const b = roadAddress(road.secondaryPoint);
  if (
    !a ||
    !b ||
    a.road !== b.road ||
    !ref ||
    typeof ref !== "object" ||
    Object.keys(ref).length !== 1 ||
    !("binary" in ref) ||
    typeof ref.binary !== "string"
  )
    return "unresolved";
  // The address axis can run either way relative to the drawn line.
  const delta = b.roadSection - a.roadSection || b.distance - a.distance;
  if (
    delta === 0 ||
    (a.roadSection === b.roadSection && Math.abs(Math.abs(delta) - lengthM) > 40 + lengthM * 0.01)
  )
    return "unresolved";
  const reverse = direction === "pos" ? delta < 0 : delta > 0;
  if (!matchesTravelLine(ref.binary, reverse ? line.toReversed() : line)) return "unresolved";
  return { direction, reverse, openlr: ref.binary };
}

/** Match a limit to one phase. Crew hours are not validity.
 * Digitraffic's liftable flag allows exceptions for abnormal transports. */
function phaseSpeedScope(
  ann: DigitrafficAnnouncement,
  line: LngLat[],
): VerifiedPhase | "unresolved" {
  const phases = roadWorkPhases(ann);
  const phase = phases[0];
  if (
    !phase ||
    phases.length !== 1 ||
    (phase.restrictionsLiftable !== undefined && typeof phase.restrictionsLiftable !== "boolean")
  )
    return "unresolved";
  const details = ann["locationDetails"] as { roadAddressLocation?: PhaseRoadAddress } | undefined;
  const road = details?.roadAddressLocation;
  if (!road) return "unresolved";
  for (const key of ["timeAndDuration", "location", "locationDetails"] as const) {
    if (canonicalSnapshotValue(phase[key]) !== canonicalSnapshotValue(ann[key]))
      return "unresolved";
  }
  if (!compatibleOpenLr(ann["locationOpenLr"], phase.locationOpenLr, road)) return "unresolved";
  const lengthM = polylineLengthM(line);
  const travel = phaseTravel(road, phase.locationOpenLr, line, lengthM);
  if (travel === "unresolved") return "unresolved";
  const start = toRestrictionInstant(ann.timeAndDuration?.startTime);
  const end = toRestrictionInstant(ann.timeAndDuration?.endTime);
  if (!start || !end || start >= end) return "unresolved";
  let speed: number | undefined;
  let length: number | undefined;
  let stops = false;
  let intermittentStops: VerifiedPhase["intermittentStops"];
  const impacts = new Set<LaneImpact>();
  const summaries = new Set<string>();
  for (const r of phase.restrictions ?? []) {
    // A new qualifier (vehicle, time or lane) must not silently disappear.
    if (
      typeof r?.type !== "string" ||
      Object.keys(r).some((key) => key !== "type" && key !== "restriction") ||
      (r.restriction !== undefined &&
        (!r.restriction || typeof r.restriction !== "object" || Array.isArray(r.restriction)))
    )
      return "unresolved";
    const token = normalizeDtToken(r.type);
    const detail = r.restriction ?? {};
    if (token === "INTERMITTENT_STOPS_AND_CLOSURE_EFFECTIVE") {
      // Only pair this separate interval with a single short-stop marker.
      // A closure, another window or a qualifier on the speed stays unresolved.
      const time = detail.timeAndDuration;
      if (
        intermittentStops ||
        !time ||
        Object.keys(detail).some((key) => key !== "name" && key !== "timeAndDuration") ||
        Object.keys(time).some((key) => key !== "startTime" && key !== "endTime")
      )
        return "unresolved";
      const from = toRestrictionInstant(time.startTime);
      const to = toRestrictionInstant(time.endTime);
      if (!from || !to || from < start || from >= to || to > end) return "unresolved";
      intermittentStops = { status: "active", start: from, end: to };
      continue;
    }
    if (Object.keys(detail).some((key) => !["name", "quantity", "unit"].includes(key)))
      return "unresolved";
    const { quantity, unit } = detail;
    switch (token) {
      case "SPEED_LIMIT":
        if (
          speed !== undefined ||
          unit !== "km/h" ||
          typeof quantity !== "number" ||
          !Number.isSafeInteger(quantity) ||
          quantity <= 0 ||
          quantity >= 255 // CoMaps reserves 255 for an unknown speed.
        )
          return "unresolved";
        speed = quantity;
        break;
      case "SPEED_LIMIT_LENGTH":
        if (
          length !== undefined ||
          unit !== "m" ||
          typeof quantity !== "number" ||
          !Number.isFinite(quantity) ||
          quantity <= 0
        )
          return "unresolved";
        length = quantity;
        break;
      case "INTERMITTENT_SHORT_TERM_STOPS":
        if (stops || quantity !== undefined || unit !== undefined) return "unresolved";
        stops = true;
        summaries.add("Liikenne pysäytetään ajoittain");
        break;
      case "ROAD_SURFACE_PAVED":
      case "SLOW_MOVING_MAINTENANCE_VEHICLE":
        if (quantity !== undefined || unit !== undefined) return "unresolved";
        break;
      default: {
        const companion = LANE_CONTROLS.get(token);
        if (!companion || quantity !== undefined || unit !== undefined) return "unresolved";
        impacts.add(companion.impact);
        summaries.add(companion.summary);
      }
    }
  }
  if (speed === undefined || stops !== (intermittentStops !== undefined)) return "unresolved";
  if (ann["features"] !== undefined && !Array.isArray(ann["features"])) return "unresolved";
  for (const feature of announcementFeatures(ann)) {
    const name = coerceString(feature?.name);
    if (!name || Object.keys(feature).some((key) => !["name", "quantity", "unit"].includes(key)))
      return "unresolved";
    if (name.toLowerCase() === "nopeusrajoitus") {
      if (feature.quantity !== speed || feature.unit !== "km/h") return "unresolved";
    } else if (
      !summaries.has(name) ||
      feature.quantity !== undefined ||
      feature.unit !== undefined
    ) {
      return "unresolved";
    }
  }
  return {
    ...(travel ? { travel } : {}),
    laneImpacts: [...impacts],
    ...(intermittentStops ? { intermittentStops } : {}),
    ...(length !== undefined && length < lengthM ? { partialLengthM: length } : {}),
  };
}

function locationDescription(ann: DigitrafficAnnouncement | null): string | undefined {
  const loc = ann?.["location"] as { description?: unknown } | undefined;
  return coerceString(loc?.description) ?? undefined;
}

function roadWorkPhases(ann: DigitrafficAnnouncement | null): DtRoadWorkPhase[] {
  const phases = ann?.["roadWorkPhases"];
  return Array.isArray(phases) ? (phases as DtRoadWorkPhase[]) : [];
}

const DT_SEVERITY_ORDER: Severity[] = ["low", "medium", "high", "critical"];

function mapDtSeverity(raw: unknown): Severity | undefined {
  switch (typeof raw === "string" ? normalizeDtToken(raw) : "") {
    case "LOW":
      return "low";
    case "HIGH":
      return "high";
    case "HIGHEST":
      return "critical";
    default:
      return undefined;
  }
}

/**
 * Worst severity across the announcement's road-work phases, with the token
 * that declared it. A phase severity token outside the vocabulary is counted
 * against the source and left out.
 */
function severityFromPhases(
  ann: DigitrafficAnnouncement | null,
  sourceId: string,
): { severity: Severity; raw: string } | undefined {
  let worst: { severity: Severity; raw: string } | undefined;
  for (const p of roadWorkPhases(ann)) {
    const s = mapDtSeverity(p.severity);
    if (s === undefined && coerceString(p.severity) !== null) {
      recordSkipped(sourceId, "unknown_value");
    }
    if (
      s &&
      (worst == null || DT_SEVERITY_ORDER.indexOf(s) > DT_SEVERITY_ORDER.indexOf(worst.severity))
    ) {
      worst = { severity: s, raw: String(p.severity).trim() };
    }
  }
  return worst;
}

function subtypeFromAnnouncement(ann: DigitrafficAnnouncement | null): string | undefined {
  const wt = roadWorkPhases(ann)[0]?.workTypes;
  if (Array.isArray(wt) && typeof wt[0]?.type === "string") return wt[0].type;
  const features = ann?.["features"];
  const first = Array.isArray(features) ? (features[0] as { name?: unknown }) : undefined;
  return typeof first?.name === "string" ? first.name : undefined;
}

function restrictionsFromPhases(ann: DigitrafficAnnouncement | null): Restriction[] | undefined {
  const out: Restriction[] = [];
  for (const p of roadWorkPhases(ann)) {
    for (const r of p.restrictions ?? []) {
      if (typeof r?.type !== "string") continue;
      const item: Restriction = { type: r.type };
      if (typeof r.restriction?.quantity === "number") item.value = r.restriction.quantity;
      if (typeof r.restriction?.unit === "string") item.unit = r.restriction.unit;
      const from = coerceString(r.restriction?.timeAndDuration?.startTime);
      const to = coerceString(r.restriction?.timeAndDuration?.endTime);
      if (from) item.validFrom = from;
      if (to) item.validTo = to;
      out.push(item);
    }
  }
  return out.length > 0 ? out : undefined;
}

// Finnish announcement-feature names → canonical dimension-restriction types.
const FEATURE_DIMENSION_TYPE: { match: string; type: string }[] = [
  { match: "leveys", type: "width" },
  { match: "korkeus", type: "height" },
  { match: "pituus", type: "length" },
  { match: "massa", type: "weight" },
];

interface DtAnnFeature {
  name?: unknown;
  quantity?: unknown;
  unit?: unknown;
}

function announcementFeatures(ann: DigitrafficAnnouncement | null): DtAnnFeature[] {
  const features = ann?.["features"];
  return Array.isArray(features) ? (features as DtAnnFeature[]) : [];
}

/**
 * Announcements without road-work phases (e.g. TRAFFIC_ANNOUNCEMENT records)
 * carry their structured restriction/speed data in `features[]` as
 * `{ name, quantity, unit }`. Derive a canonical speed limit from a Finnish
 * "Nopeusrajoitus" feature only when there are no phases to read it from.
 */
function speedLimitFromFeatures(ann: DigitrafficAnnouncement | null): number | undefined {
  if (roadWorkPhases(ann).length > 0) return undefined;
  for (const f of announcementFeatures(ann)) {
    const name = coerceString(f.name);
    if (name?.toLowerCase().includes("nopeusrajoitus") && typeof f.quantity === "number") {
      return f.quantity;
    }
  }
  return undefined;
}

/** Dimension restrictions derived from phase-less announcement features. */
function restrictionsFromFeatures(ann: DigitrafficAnnouncement | null): Restriction[] | undefined {
  if (roadWorkPhases(ann).length > 0) return undefined;
  const out: Restriction[] = [];
  for (const f of announcementFeatures(ann)) {
    const name = coerceString(f.name);
    if (!name || typeof f.quantity !== "number") continue;
    const lower = name.toLowerCase();
    const dim = FEATURE_DIMENSION_TYPE.find((d) => lower.includes(d.match));
    if (!dim) continue;
    const item: Restriction = { type: dim.type, value: f.quantity };
    const unit = coerceString(f.unit);
    if (unit) item.unit = unit;
    out.push(item);
  }
  return out.length > 0 ? out : undefined;
}

function directionFromAnnouncement(ann: DigitrafficAnnouncement | null): string | undefined {
  const ral = (
    ann?.["locationDetails"] as
      | { roadAddressLocation?: { direction?: unknown; directionDescription?: unknown } }
      | undefined
  )?.roadAddressLocation;
  const desc = coerceString(ral?.directionDescription);
  if (desc) return desc;
  const dir = coerceString(ral?.direction);
  return dir && dir.toUpperCase() !== "UNKNOWN" ? dir : undefined;
}

/** Road name + number live deep under the announcement's location details. */
function roadsFromAnnouncement(ann: DigitrafficAnnouncement | null, reverse = false): RoadRef[] {
  const ral = (
    ann?.["locationDetails"] as
      | {
          roadAddressLocation?: {
            primaryPoint?: DigitrafficPrimaryPoint;
            secondaryPoint?: DigitrafficPrimaryPoint;
          };
        }
      | undefined
  )?.roadAddressLocation;
  const primary = reverse ? ral?.secondaryPoint : ral?.primaryPoint;
  if (!primary) return [];
  const name = coerceString(primary.roadName);
  const road = primary.roadAddress?.road;
  const ref = typeof road === "number" ? String(road) : coerceString(road);
  const displayName = name ?? ref;
  if (!displayName) return [];
  const roadRef: RoadRef = { name: displayName, ...(ref ? { ref } : {}) };
  // Keep the destination label at the travel end when reversing the line.
  const to = coerceString((reverse ? ral?.primaryPoint : ral?.secondaryPoint)?.roadName);
  if (to) roadRef.to = to;
  return [roadRef];
}

interface DtAdminPoint {
  municipality?: unknown;
  province?: unknown;
}

function addText(texts: Set<string>, value: unknown): void {
  const text = coerceString(value);
  if (text !== null) texts.add(text);
}

/** Distinct administrative areas (municipality/province + areaLocation names). */
function regionsFromAnnouncement(ann: DigitrafficAnnouncement | null): string[] | undefined {
  const locationDetails = ann?.["locationDetails"] as
    | {
        roadAddressLocation?: {
          primaryPoint?: DtAdminPoint;
          secondaryPoint?: DtAdminPoint;
        };
        areaLocation?: { areas?: { name?: unknown }[] };
      }
    | undefined;
  const regions = new Set<string>();
  const ral = locationDetails?.roadAddressLocation;
  addText(regions, ral?.primaryPoint?.municipality);
  addText(regions, ral?.primaryPoint?.province);
  addText(regions, ral?.secondaryPoint?.municipality);
  addText(regions, ral?.secondaryPoint?.province);
  for (const area of locationDetails?.areaLocation?.areas ?? []) {
    addText(regions, area?.name);
  }
  return regions.size > 0 ? [...regions] : undefined;
}

/** Announcement comment plus any substantive road-work-phase comments. */
function descriptionFromAnnouncement(ann: DigitrafficAnnouncement | null): string | undefined {
  const parts = new Set<string>();
  addText(parts, ann?.["comment"]);
  for (const p of roadWorkPhases(ann)) addText(parts, p.comment);
  if (parts.size > 0) return [...parts].join("\n");
  return locationDescription(ann);
}

interface DtLocation {
  countryCode?: unknown;
  locationTableNumber?: unknown;
}

/**
 * Alert-C / TMC reference from the announcement's `location` block. Set
 * `tmc = { country, table, code }` only when the feed carries an Alert-C
 * country code; otherwise fall back to a provider-scoped `external` ref so the
 * location code is preserved without fabricating a country.
 */
function externalRefsFromAnnouncement(
  ann: DigitrafficAnnouncement | null,
): RoadEvent["externalRefs"] {
  const location = ann?.["location"] as DtLocation | undefined;
  const ral = (
    ann?.["locationDetails"] as
      | { roadAddressLocation?: { primaryPoint?: { alertCLocation?: { locationCode?: unknown } } } }
      | undefined
  )?.roadAddressLocation;
  const code = ral?.primaryPoint?.alertCLocation?.locationCode;
  // Alert-C location codes and table numbers are whole numbers from 0.
  const whole = (value: unknown) =>
    typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
  const codeNum = whole(code);
  if (codeNum === undefined) return undefined;

  const country =
    typeof location?.countryCode === "number" ? String(location.countryCode) : undefined;
  const table = whole(location?.locationTableNumber);

  if (country && table != null) {
    return { tmc: { country, table, code: codeNum } };
  }
  return { external: { system: "alertc-fi", code: String(codeNum) } };
}

/** Values of the source's early-closing field that terminate a record. */
const DT_TERMINAL: Record<string, "closed" | "canceled"> = {
  CLOSED: "closed",
  CANCELED: "canceled",
  CANCELLED: "canceled",
};

/**
 * Has the publisher explicitly ended this record? A terminal record withdraws
 * its predecessor whether or not it still carries geometry, so this is checked
 * before localization.
 */
function terminalStatusOf(
  props: DigitrafficProperties,
  ann: DigitrafficAnnouncement | null,
): "closed" | "canceled" | undefined {
  for (const raw of [props["earlyClosing"], ann?.["earlyClosing"]]) {
    const token = coerceString(raw);
    if (token) {
      const mapped = DT_TERMINAL[normalizeDtToken(token)];
      if (mapped) return mapped;
    }
  }
  return undefined;
}

function readFeatureCollection(
  geojson: string | Buffer | object,
): DigitrafficFeatureCollection | null {
  try {
    const text = typeof geojson === "string" || Buffer.isBuffer(geojson);
    return (text ? jsonOf(geojson, "the message list") : geojson) as DigitrafficFeatureCollection;
  } catch (err) {
    coreLog.warn("[digitraffic] failed to parse JSON input:", err);
    return null;
  }
}

/** Build one road event from an already-validated feature. */
function buildDigitrafficEvent(
  props: DigitrafficProperties,
  geometry: GeoJsonGeometry,
  situationId: string,
  src: SourceDescriptor,
  fetchedAt: string,
  publicationTime: string | null,
): RoadEvent {
  const situationType = coerceString(props.situationType) ?? "";
  const announcementType = coerceString(props.trafficAnnouncementType);
  const codeForMapping = announcementType ?? situationType;
  const ann = firstAnnouncement(props.announcements);
  // The crosswalk is keyed on the v1 underscore vocabulary, so the v2
  // space-separated tokens are canonicalized before lookup. `subtype` keeps
  // the publisher's original token.
  const classification = digitrafficClassification(
    normalizeDtToken(situationType),
    announcementType ? normalizeDtToken(announcementType) : undefined,
    roadWorkPhases(ann).flatMap((p) =>
      (p.workTypes ?? []).flatMap((w) =>
        typeof w?.type === "string" ? [normalizeDtToken(w.type)] : [],
      ),
    ),
  );
  if (
    situationType !== "" &&
    ![situationType, announcementType].some(
      (t) => t !== null && Object.hasOwn(DIGITRAFFIC_SITUATIONS, normalizeDtToken(t)),
    )
  ) {
    recordSkipped(src.id, "unknown_value");
  }
  const coarse = DT_COARSE[normalizeDtToken(codeForMapping)];
  const { type, category, isPlanned } =
    coarse !== undefined ? coarseType(coarse) : coarseOf(classification);
  const headline = coerceString(ann?.title) ?? type;
  const validFrom = coerceString(ann?.timeAndDuration?.startTime) ?? null;
  const validTo = coerceString(ann?.timeAndDuration?.endTime) ?? null;

  const phaseSeverity = severityFromPhases(ann, src.id);
  const severity = phaseSeverity?.severity ?? deriveSeverity({});

  const restrictions = restrictionsFromPhases(ann) ?? restrictionsFromFeatures(ann);
  const phaseLimit = speedLimitFromPhases(ann);
  const speedLimitKph = phaseLimit ?? speedLimitFromFeatures(ann);
  // A record reaching here was not ended, so an early-closing value it states
  // is one the vocabulary does not hold.
  if ([props["earlyClosing"], ann?.["earlyClosing"]].some((v) => coerceString(v) !== null)) {
    recordSkipped(src.id, "unknown_value");
  }
  const restrictionDetails = digitrafficRestrictionDetails(props as Record<string, unknown>, src);

  // The vehicle contract owns dimensions and their applicability. It
  // does not establish that a speed applies everywhere in the work zone.
  let phaseSpeed: SituationHints["phaseSpeed"];
  if (ann && phaseLimit !== undefined) {
    const ordered = orderWorkSections(geometry);
    const line = orderedLine(ordered);
    phaseSpeed = line ? phaseSpeedScope(ann, line) : "unresolved";
    if (typeof phaseSpeed === "object") {
      geometry =
        phaseSpeed.travel && line
          ? { type: "LineString", coordinates: phaseSpeed.travel.reverse ? line.reverse() : line }
          : ordered;
    }
    if (restrictionDetails && phaseSpeed === "unresolved") {
      // Retain a consistent numeric speed as evidence only. A minimum
      // across different limits has no such meaning.
      const limits = restrictions?.filter((r) => normalizeDtToken(r.type) === "SPEED_LIMIT");
      if (
        limits?.length &&
        limits.every((r) => r.unit === "km/h" && r.value === phaseLimit) &&
        phaseLimit > 0
      ) {
        phaseSpeed = "partial";
      }
    }
  }

  const travel = typeof phaseSpeed === "object" ? phaseSpeed.travel : undefined;
  const direction = directionFromAnnouncement(ann);
  const recordTime =
    coerceString(props.versionTime) ??
    coerceString(props.dataUpdatedTime) ??
    coerceString(props.releaseTime);

  return {
    id: `${src.id}:${situationId}`,
    source: src.id,
    sourceFormat: "digitraffic",
    domain: "roads",
    kind: "event",
    situation: {
      ...(phaseSpeed ? { phaseSpeed } : {}),
      ...(classification !== undefined ? { classification } : {}),
      ...(recordTime !== null ? { sourceUpdatedAt: recordTime } : {}),
      ...(coerceString(ann?.title) === null ? { headlineFromSource: false as const } : {}),
      ...(phaseSeverity ? { severityRaw: phaseSeverity.raw } : {}),
    },
    type,
    subtype: subtypeFromAnnouncement(ann) ?? (codeForMapping || undefined),
    category,
    isPlanned,
    severity,
    severitySource: phaseSeverity ? "declared" : "derived",
    status: "active",
    geometry,
    direction,
    ...(travel
      ? {
          directionRef: { basis: "geometry" as const, value: "positive" as const, text: direction },
        }
      : {}),
    roads: roadsFromAnnouncement(ann, travel?.reverse),
    roadState: roadStateFromPhases(ann),
    speedLimitKph,
    restrictions,
    ...(restrictionDetails !== undefined ? { restrictionDetails } : {}),
    regions: regionsFromAnnouncement(ann),
    // The primary Alert-C point would be the wrong start on a reversed line.
    externalRefs: travel
      ? { ...(!travel.reverse ? externalRefsFromAnnouncement(ann) : {}), openlr: travel.openlr }
      : externalRefsFromAnnouncement(ann),
    // Source working hours are when a crew is on site, not when the event
    // applies. Copying them here made a roadwork look inactive overnight and a
    // phase-scoped limit look as though it switched off; they now travel only
    // as restriction display context.
    headline,
    description: descriptionFromAnnouncement(ann),
    validFrom,
    validTo,
    sourceRaw: {
      ...props,
      ...(publicationTime !== null &&
      [props.versionTime, props.dataUpdatedTime, props.releaseTime].every((v) => v == null)
        ? { observationTimestampBasis: { sourcePath: "$.dataUpdatedTime", value: publicationTime } }
        : {}),
    },
    origin: feedOrigin(src),
    dataUpdatedAt: recordTime ?? publicationTime ?? fetchedAt,
    fetchedAt,
    isStale: false,
  };
}

interface DigitrafficRecordResult {
  record?: RoadSnapshotRecord;
  error?: { code: string; id: string | null; sourcePath: string };
  skippedNoGeometry?: true;
}

/**
 * Account for exactly one source feature. Each feature becomes a disposition,
 * never a silent drop: a feature with no stable identity is an error rather
 * than an index-numbered event, and a valid record whose geometry is missing is
 * `unlocatable` rather than absent.
 */
function digitrafficSnapshotRecord(
  rawFeature: unknown,
  sourcePath: string,
  src: SourceDescriptor,
  fetchedAt: string,
  publicationTime: string | null,
  strictMetadata: boolean,
): DigitrafficRecordResult {
  let situationId: string | null = null;
  try {
    const feature = rawFeature as DigitrafficFeature;
    const props = feature.properties ?? {};
    situationId = coerceString(props.situationId);
    if (!situationId) {
      return { error: { code: "missing_identity", id: null, sourcePath } };
    }
    const id = `${src.id}:${situationId}`;
    const rawVersion = props["version"];
    const version =
      typeof rawVersion === "number" && Number.isSafeInteger(rawVersion) && rawVersion >= 0
        ? rawVersion
        : null;
    if (rawVersion != null && version === null) {
      return { error: { code: "invalid_version", id, sourcePath: `${sourcePath}.version` } };
    }
    const versionTime = coerceString(props.versionTime);
    if (versionTime !== null && parseRestrictionInstant(versionTime) === null) {
      return {
        error: { code: "invalid_version_time", id, sourcePath: `${sourcePath}.versionTime` },
      };
    }

    const ann = firstAnnouncement(props.announcements);
    if (strictMetadata) {
      const invalidField = [
        ["versionTime", props.versionTime],
        ["dataUpdatedTime", props.dataUpdatedTime],
        ["releaseTime", props.releaseTime],
        ["announcements[0].timeAndDuration.startTime", ann?.timeAndDuration?.startTime],
        ["announcements[0].timeAndDuration.endTime", ann?.timeAndDuration?.endTime],
      ].find(([, value]) => value != null && parseRestrictionInstant(value) === null);
      if (invalidField)
        return {
          error: { code: "invalid_timestamp", id, sourcePath: `${sourcePath}.${invalidField[0]}` },
        };
      const start = parseRestrictionInstant(ann?.timeAndDuration?.startTime);
      const end = parseRestrictionInstant(ann?.timeAndDuration?.endTime);
      if (start !== null && end !== null && end < start) {
        return {
          error: {
            code: "invalid_window",
            id,
            sourcePath: `${sourcePath}.announcements[0].timeAndDuration`,
          },
        };
      }
      if (
        [props.versionTime, props.dataUpdatedTime, props.releaseTime, publicationTime].every(
          (value) => value == null,
        )
      ) {
        return { error: { code: "missing_update_time", id, sourcePath } };
      }
    }
    const terminal = terminalStatusOf(props, ann);
    const geometry = usableGeometry(feature.geometry);

    if (terminal) {
      // Checked before localization, so an explicitly ended record can still
      // withdraw its predecessor with no geometry of its own.
      return {
        record: {
          id,
          version,
          versionTime,
          fingerprint: canonicalTerminalFingerprint(id, terminal, version, versionTime),
          disposition: "terminal",
        },
      };
    }

    if (geometry === undefined) {
      return {
        record: {
          id,
          version,
          versionTime,
          fingerprint: `unlocatable:${id}`,
          disposition: "unlocatable",
        },
        skippedNoGeometry: true,
      };
    }

    const event = buildDigitrafficEvent(
      props,
      geometry,
      situationId,
      src,
      fetchedAt,
      publicationTime,
    );
    return {
      record: {
        id,
        version,
        versionTime,
        fingerprint: snapshotFingerprint(event),
        disposition: "accepted",
        event,
      },
    };
  } catch (err) {
    coreLog.warn("[digitraffic] skipped malformed feature:", situationId, err);
    return {
      error: {
        code: "malformed_record",
        id: situationId === null ? null : `${src.id}:${situationId}`,
        sourcePath,
      },
    };
  }
}

function canonicalTerminalFingerprint(
  id: string,
  terminal: string,
  version: number | null,
  versionTime: string | null,
): string {
  return `terminal:${id}:${terminal}:${version ?? ""}:${versionTime ?? ""}`;
}

/**
 * Account for every record of one Digitraffic partition, reporting rather than
 * suppressing errors. The tolerant array-returning `parseDigitraffic` wrapper
 * stays available for sources that do not declare a complete snapshot.
 */
function parseDigitrafficInternal(
  input: unknown,
  src: SourceDescriptor,
  opts: { fetchedAt?: string } = {},
  strictMetadata = true,
): RoadSnapshotReport {
  const fetchedAt = opts.fetchedAt ?? new Date().toISOString();
  const payload = readFeatureCollection(input as string | Buffer | object);
  if (payload === null || typeof payload !== "object") {
    return {
      inputCount: 0,
      records: [],
      errors: [{ code: "invalid_envelope", id: null, sourcePath: "$" }],
    };
  }
  const features = payload.features;
  if (!Array.isArray(features)) {
    return {
      inputCount: 0,
      records: [],
      errors: [{ code: "missing_records_path", id: null, sourcePath: "features" }],
    };
  }

  if (Buffer.isBuffer(input)) accountFor(input);
  const publicationTime = toRestrictionInstant(payload["dataUpdatedTime"]);
  if (strictMetadata && payload["dataUpdatedTime"] != null && publicationTime === null) {
    return {
      inputCount: features.length,
      records: [],
      errors: [{ code: "invalid_timestamp", id: null, sourcePath: "$.dataUpdatedTime" }],
    };
  }
  const records: RoadSnapshotRecord[] = [];
  const errors: RoadSnapshotReport["errors"] = [];
  let skippedNoGeometry = 0;
  features.forEach((feature, index) => {
    const outcome = digitrafficSnapshotRecord(
      feature,
      `features[${index}]`,
      src,
      fetchedAt,
      publicationTime,
      strictMetadata,
    );
    if (outcome.error) errors.push(outcome.error);
    if (outcome.record) records.push(outcome.record);
    if (outcome.skippedNoGeometry) skippedNoGeometry++;
  });
  if (skippedNoGeometry > 0) recordSkipped(src.id, "no_geometry", skippedNoGeometry);
  return { inputCount: features.length, records, errors };
}

/** Strict companion entry point for complete-snapshot acceptance. */
export function parseDigitrafficSnapshot(
  input: unknown,
  src: SourceDescriptor,
  opts: { fetchedAt?: string } = {},
): RoadSnapshotReport {
  return parseDigitrafficInternal(input, src, opts);
}

/**
 * Parse a Digitraffic (Fintraffic) traffic-message Simple GeoJSON feed and
 * return an array of RoadEvent observations. Throws on a body without its
 * features; per-feature problems are logged, and the features left out for them
 * are counted as malformed.
 *
 * Records are reconciled by their own `situationId`, not by proximity: two
 * distinct situations at one coordinate are two facts, and merging them would
 * lose one of them.
 */
export function parseDigitraffic(
  geojson: string | Buffer | object,
  src: SourceDescriptor,
): RoadEvent[] {
  const report = withEnvelope(parseDigitrafficInternal(geojson, src, {}, false));
  // A feature without a usable identity or version is left out here; the
  // reporting entry point refuses the whole snapshot for it instead.
  recordSkipped(src.id, "malformed", report.inputCount - report.records.length);
  if (report.errors.length > 0) {
    for (const error of report.errors) {
      coreLog.warn(`[digitraffic] ${src.id}: ${error.code} at ${error.sourcePath}`);
    }
  }
  const tolerant: RoadSnapshotReport = {
    inputCount: report.records.length,
    records: report.records,
    errors: [],
  };
  try {
    return reconcileRoadSnapshots([tolerant]).observations as RoadEvent[];
  } catch (err) {
    // The tolerant entry point never fails a whole feed on a version conflict;
    // the reporting entry point is where such a snapshot is rejected.
    coreLog.warn(`[digitraffic] ${src.id}: reconciliation fell back to last-wins:`, err);
    const byId = new Map<string, RoadEvent>();
    for (const record of report.records) {
      if (record.disposition === "accepted" && record.event) {
        byId.set(record.id, record.event as RoadEvent);
      }
    }
    return [...byId.values()];
  }
}
