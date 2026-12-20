import type { Confidence } from "@openconditions/core";
import {
  getXmlAttribute,
  getXmlChild,
  getXmlChildText,
  isXmlObject,
  type XmlObject,
  xmlNodeToArray,
} from "@openconditions/datex2";
import type { Effect, InformationSource, Issue, Validity } from "@openconditions/model";
import {
  DATEX2_DELAY_BANDS,
  DATEX2_DELAY_TYPES,
  DATEX2_ROADWORKS_DURATIONS,
  DATEX2_ROADWORKS_SCALES,
  DATEX2_SOURCE_TYPES,
  datexDiscriminator,
  type RoadRestrictionDetailsV1,
} from "@openconditions/model-roads";
import {
  type DatexRestrictionContext,
  datexApplicabilityVehicles,
  datexRestrictionDetails,
} from "./datex-restrictions.js";
import {
  collectLeaf,
  leafNumber,
  multilingual,
  multilingualText,
  text,
  valueContexts,
  xsBoolean,
} from "./datex-xml.js";
import type { Restriction, RoadEvent } from "./model.js";
import { entryOf } from "./situation/location.js";
import type { SourceDescriptor } from "./types.js";

/** How one DATEX record's lifecycle reads. */
export interface DatexLifecycle {
  status: RoadEvent["status"];
  /** The situation's lifecycle, where it says more than active or ended. */
  validityStatus?: Validity["status"];
  /** Present when the status does not establish that the record is in force. */
  statusIssue?: Issue;
}

/**
 * The lifecycle a DATEX `validityStatus` declares (`ValidityStatusEnum`: v2.3
 * `active | suspended | definedByValidityTimeSpec`, v3.7 adding `planned` and
 * `_extended`). `definedByValidityTimeSpec` holds the record to its time
 * specification and `active` declares it in force. `planned` and `suspended`
 * declare it not in force whatever its time specification says, and an
 * `_extended`, missing or unrecognised value does not say; those records stay
 * current, but their effects carry `unsupported_status`, as the restriction
 * contract's do, so none routes or exports as active. Publishers that end a
 * record with a token outside the enumeration (`cancelled`, `archived`,
 * `inactive`) have it ended.
 */
export function datexLifecycle(validity: XmlObject): DatexLifecycle {
  const node = validity["validityStatus"];
  const raw = text(node);
  switch (raw) {
    case "active":
    case "definedByValidityTimeSpec":
      return { status: "active" };
    case "cancelled":
    case "archived":
    case "inactive":
      return { status: raw };
  }
  const extendedValue = isXmlObject(node) ? getXmlAttribute(node, "_extendedValue") : undefined;
  const statusIssue: Issue = {
    code: "unsupported_status",
    sourcePath: "situationRecord.validity.validityStatus",
    sourceTokens: {
      validityStatus: raw ?? null,
      ...(extendedValue !== undefined ? { extendedValue } : {}),
    },
  };
  if (raw === "suspended") return { status: "inactive", validityStatus: "suspended", statusIssue };
  if (raw === "planned") return { status: "active", validityStatus: "planned", statusIssue };
  return { status: "active", validityStatus: "unknown", statusIssue };
}

/**
 * The `ValidityStatusEnum` values of v2.3 and v3.7 that `datexLifecycle`
 * reads, and the tokens outside the enumeration that publishers end a record
 * with. `_extended`, whose meaning lives in an extension schema, is not read.
 */
export const READ_VALIDITY_STATUSES = new Set([
  "active",
  "suspended",
  "definedByValidityTimeSpec",
  "planned",
  "cancelled",
  "archived",
  "inactive",
]);

/** `OperatorActionStatusEnum` as the kernel's action statuses. */
const ACTION_STATUS: Readonly<Record<string, NonNullable<Effect["actionStatus"]>>> = {
  requested: "requested",
  approved: "approved",
  beingImplemented: "being_implemented",
  implemented: "implemented",
  rejected: "rejected",
  terminationRequested: "termination_requested",
  beingTerminated: "being_terminated",
};

/**
 * What a record says about the measure it states, beyond its type: the
 * operator action's status, whether the measure is mandatory or advisory, the
 * traffic it applies to, and record-level issues every effect carries.
 */
export interface DatexMeasure {
  actionStatus?: Effect["actionStatus"];
  compliance?: Effect["compliance"];
  trafficTypes?: string[];
  trafficDirections?: string[];
  effectIssues: Issue[];
}

/**
 * An `OperatorAction`'s `operatorActionStatus` and a `NetworkManagement`'s
 * `complianceOption`, `applicableForTrafficType`,
 * `applicableForTrafficDirection` and `placesAtWhichApplicable`. An action
 * status outside the enumeration (or `_extended`) establishes nothing, so the
 * effects carry `unsupported_status` and never route; an unreadable
 * compliance is `unknown`. A measure that applies only at some
 * kinds of place within its location (in tunnels, on bridges) applies under a
 * condition no effect can carry: its effects are partial, never routed as if
 * the whole location were affected.
 */
export function measureOf(rec: XmlObject): DatexMeasure {
  const effectIssues: Issue[] = [];
  const actionNode = rec["operatorActionStatus"];
  const action = text(actionNode);
  const actionStatus = entryOf(ACTION_STATUS, action);
  if (action !== undefined && actionStatus === undefined) {
    const extendedValue = isXmlObject(actionNode)
      ? getXmlAttribute(actionNode, "_extendedValue")
      : undefined;
    effectIssues.push({
      code: "unsupported_status",
      sourcePath: "situationRecord.operatorActionStatus",
      sourceTokens: {
        operatorActionStatus: action,
        ...(extendedValue !== undefined ? { extendedValue } : {}),
      },
    });
  }
  const declared = getXmlChildText(rec, "complianceOption");
  const compliance =
    declared === undefined
      ? undefined
      : declared === "mandatory" || declared === "advisory"
        ? declared
        : ("unknown" as const);
  const trafficTypes = xmlNodeToArray(rec["applicableForTrafficType"])
    .map(text)
    .filter((v): v is string => v !== undefined);
  const trafficDirections = xmlNodeToArray(rec["applicableForTrafficDirection"])
    .map(text)
    .filter((v): v is string => v !== undefined);
  const places = xmlNodeToArray(rec["placesAtWhichApplicable"])
    .map(text)
    .filter((v): v is string => v !== undefined);
  if (places.length > 0) {
    effectIssues.push({
      code: "compound_condition",
      sourcePath: "situationRecord.placesAtWhichApplicable",
      sourceTokens: { placesAtWhichApplicable: places },
    });
  }
  return {
    ...(actionStatus !== undefined ? { actionStatus } : {}),
    ...(compliance !== undefined ? { compliance } : {}),
    ...(trafficTypes.length > 0 ? { trafficTypes } : {}),
    ...(trafficDirections.length > 0 ? { trafficDirections } : {}),
    effectIssues,
  };
}

/**
 * What an unplanned event's `trafficConstrictionType` (v3 on the record, v2
 * in its `impact`) says about the road, by the enumeration's definitions: a
 * road "totally obstructed, for all vehicles in both directions" is closed; a
 * carriageway "totally obstructed in the specified direction" is closed as a
 * carriageway; lanes "totally obstructed" are closed lanes. A partial
 * obstruction leaves the road and its lanes passable and declares nothing.
 */
export const CONSTRICTION: Readonly<
  Record<string, { roadState: NonNullable<RoadEvent["roadState"]>; scope?: "carriageway" }>
> = {
  roadBlocked: { roadState: "closed" },
  carriagewayBlocked: { roadState: "closed", scope: "carriageway" },
  lanesBlocked: { roadState: "some_lanes_closed" },
};

export function constrictionOf(rec: XmlObject): string | undefined {
  return (
    getXmlChildText(rec, "trafficConstrictionType") ??
    getXmlChildText(getXmlChild(rec, "impact"), "trafficConstrictionType")
  );
}

/**
 * The work zone a roadworks record's `mobility` declares: works "moving" are
 * a moving work zone, "stationary" ones a static one; an unknown mobility
 * says neither.
 */
export function workZoneTypeOf(rec: XmlObject): RoadEvent["workZoneType"] | undefined {
  switch (getXmlChildText(getXmlChild(rec, "mobility"), "mobilityType")) {
    case "mobile":
      return "moving";
    case "stationary":
      return "static";
    default:
      return undefined;
  }
}

/** The record's remaining capacity (`impact/capacityRemaining`), a percentage. */
export function capacityRemainingOf(rec: XmlObject): number | undefined {
  const raw = getXmlChildText(getXmlChild(rec, "impact"), "capacityRemaining");
  const n = raw === undefined ? Number.NaN : Number(raw);
  return Number.isFinite(n) && n >= 0 && n <= 100 ? n : undefined;
}

/** The record's `impact/delays`, where both versions describe a delay. */
export const delaysNode = (rec: XmlObject) => getXmlChild(getXmlChild(rec, "impact"), "delays");

/**
 * The band and the description of the record's delay (`impact/delays`
 * `delayBand` and `delaysType`), each beside or instead of its length.
 */
export function delayDescriptionOf(rec: XmlObject): Pick<RoadEvent, "delayBand" | "delayType"> {
  const delays = delaysNode(rec);
  const band = entryOf(DATEX2_DELAY_BANDS, getXmlChildText(delays, "delayBand"));
  const type = entryOf(DATEX2_DELAY_TYPES, getXmlChildText(delays, "delaysType"));
  return {
    ...(band !== undefined ? { delayBand: band as RoadEvent["delayBand"] } : {}),
    ...(type !== undefined ? { delayType: type as RoadEvent["delayType"] } : {}),
  };
}

/** The works' duration class: v3's `roadworksDurationClassification`, v2.3's `roadworksDuration`. */
export const roadworksDurationTokenOf = (rec: XmlObject) =>
  getXmlChildText(rec, "roadworksDurationClassification") ??
  getXmlChildText(rec, "roadworksDuration");

/**
 * What a roadworks record says of the works beyond their kind: their scale,
 * their duration class (v3 `roadworksDurationClassification`, v2.3
 * `roadworksDuration`), whether they are urgent and whether they are carried
 * out under traffic.
 */
export function roadworksOf(rec: XmlObject): RoadEvent["roadworks"] {
  const scale = entryOf(DATEX2_ROADWORKS_SCALES, getXmlChildText(rec, "roadworksScale"));
  const durationClass = entryOf(DATEX2_ROADWORKS_DURATIONS, roadworksDurationTokenOf(rec));
  const urgent = xsBoolean(getXmlChildText(rec, "urgentRoadworks"));
  const underTraffic = xsBoolean(getXmlChildText(rec, "underTraffic"));
  const out = {
    ...(scale !== undefined ? { scale } : {}),
    ...(durationClass !== undefined ? { durationClass } : {}),
    ...(urgent !== undefined ? { urgent } : {}),
    ...(underTraffic !== undefined ? { underTraffic } : {}),
  };
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * Who or what supplied the record's information (`source`): the kind of
 * informant, its name in every language given, the publisher's id of it, its
 * country and whether the publisher holds it reliable. A country is read when
 * it is a two-letter code; v2.3's `other` names none.
 */
export function informationSourceOf(rec: XmlObject): InformationSource | undefined {
  const source = getXmlChild(rec, "source");
  if (source === undefined) return undefined;
  const type = entryOf(DATEX2_SOURCE_TYPES, getXmlChildText(source, "sourceType"));
  const name = multilingualText(getXmlChild(source, "sourceName"));
  const id = getXmlChildText(source, "sourceIdentification")?.trim();
  const country = getXmlChildText(source, "sourceCountry")?.trim();
  const reliable = xsBoolean(getXmlChildText(source, "reliable"));
  const out = {
    ...(type !== undefined ? { type: type as NonNullable<InformationSource["type"]> } : {}),
    ...(name !== undefined ? { name } : {}),
    ...(id ? { id } : {}),
    ...(country !== undefined && /^[a-z]{2}$/i.test(country)
      ? { country: country.toUpperCase() }
      : {}),
    ...(reliable !== undefined ? { reliable } : {}),
  };
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * The state of the road a `RoadOrCarriagewayOrLaneManagementTypeEnum` value
 * declares, by the enumeration's own definitions. Values that manage lanes
 * without closing or opening the road (`narrowLanes`, `hardShoulderRunning…`,
 * `keepToTheLeft`) declare none. `contraflow` ("two-way traffic is temporarily
 * sharing a single carriageway") is not alternating single-lane working; the
 * record is typed a contraflow instead.
 */
const ROAD_STATES: Readonly<Record<string, RoadEvent["roadState"]>> = {
  // "The road is closed to vehicles with the specified characteristics or all."
  roadClosed: "closed",
  // "Carriageway closures are in operation at the specified location."
  carriagewayClosures: "closed",
  // Closed for the duration of the winter, every night, or intermittently for
  // short durations; a schedule the record carries narrows when.
  closedPermanentlyForTheWinter: "closed",
  overnightClosures: "closed",
  intermittentShortTermClosures: "closed",
  // "Traffic is being directed back down the opposite carriageway."
  turnAroundInOperation: "closed",
  laneClosures: "some_lanes_closed",
  // "Do not use the specified lane(s) or carriageway(s)."
  doNotUseSpecifiedLanesOrCarriageways: "some_lanes_closed",
  // "Traffic is being controlled to move in alternate single lines."
  singleAlternateLineTraffic: "single_lane_alternating",
  // "The road has been cleared of earlier reported problems."
  roadCleared: "open",
};

export function roadStateOf(rec: XmlObject): RoadEvent["roadState"] | undefined {
  const raw = getXmlChildText(rec, "roadOrCarriagewayOrLaneManagementType");
  return entryOf(ROAD_STATES, raw);
}

/**
 * The record's lane counts. `numberOfLanesRestricted` counts the normally
 * usable lanes "restricted either fully or partially": a narrowed or shifted
 * lane is restricted and still open, so the count is not of closed lanes and
 * never reads as one. `numberOfOperationalLanes` counts the lanes that remain
 * fully operational. The lane total is the `originalNumberOfLanes`, else the
 * restricted and operational lanes together. The counts live under `impact`
 * (older feeds put them on the record).
 */
export function lanesOf(rec: XmlObject): RoadEvent["lanesAffected"] | undefined {
  const impact = getXmlChild(rec, "impact");
  const count = (name: string): number | undefined => {
    const raw = getXmlChildText(impact, name) ?? getXmlChildText(rec, name);
    const n = raw === undefined || raw.trim() === "" ? Number.NaN : Number(raw);
    return Number.isSafeInteger(n) && n >= 0 ? n : undefined;
  };
  const restricted = count("numberOfLanesRestricted");
  const operational = count("numberOfOperationalLanes");
  // v2.3 states the original lane count in the impact, v3 on the location's carriageway.
  const declared = leafNumber(rec, "originalNumberOfLanes");
  const original =
    declared !== undefined && Number.isSafeInteger(declared) && declared >= 0
      ? declared
      : undefined;
  const total =
    original !== undefined && original > 0
      ? original
      : restricted !== undefined && operational !== undefined && restricted + operational > 0
        ? restricted + operational
        : undefined;
  const lanes = {
    ...(total !== undefined ? { total } : {}),
    ...(restricted !== undefined ? { restricted } : {}),
    ...(operational !== undefined ? { operational } : {}),
  };
  return Object.keys(lanes).length > 0 ? lanes : undefined;
}

/**
 * The most specific source sub-classification for the record. The cause's
 * causeType wins when present (e.g. "roadMaintenance"); otherwise the record's
 * own typed discriminator is used — each DATEX situationRecord subclass carries
 * its own (accidentType, obstructionType, generalNetworkManagementType for
 * movable-bridge openings, abnormalTrafficType for congestion detail,
 * speedManagementType, …), then the discriminator the record class declares in
 * either DATEX version. Without this, those records fell back to the generic
 * record class name and lost their specific kind.
 */
export function subtypeOf(rec: XmlObject, recordClass: string): string | undefined {
  const discriminator = datexDiscriminator(recordClass);
  // `_extended` names no kind: its meaning lives in an extension schema.
  return [
    getXmlChildText(getXmlChild(rec, "cause"), "causeType"),
    ...[
      "accidentType",
      "obstructionType",
      "environmentalObstructionType",
      "vehicleObstructionType",
      "generalNetworkManagementType",
      "abnormalTrafficType",
      "speedManagementType",
      ...(discriminator === undefined ? [] : [discriminator]),
    ].map((name) => getXmlChildText(rec, name)),
  ].find((value) => value !== undefined && value !== "_extended");
}

export function speedLimitOf(rec: XmlObject): number | undefined {
  const raw = getXmlChildText(rec, "temporarySpeedLimit");
  if (raw == null) return undefined;
  const n = Number(raw);
  return Number.isFinite(n) ? n : undefined;
}

export function detourOf(rec: XmlObject): string | undefined {
  const node = getXmlChild(rec, "reroutingItineraryDescription");
  return (
    multilingual(node, "en") ??
    getXmlChildText(rec, "reroutingItineraryDescription") ??
    getXmlChildText(rec, "reroutingManagementType")
  );
}

/** The record's creation reference and the situations its situation names as related. */
export function relatedRefsOf(
  rec: XmlObject,
  situations: readonly string[] = [],
): string[] | undefined {
  const ref = getXmlChildText(rec, "situationRecordCreationReference");
  const out = [...new Set([...(ref ? [ref] : []), ...situations])];
  return out.length > 0 ? out : undefined;
}

export function confidenceOf(rec: XmlObject): Confidence | undefined {
  switch (getXmlChildText(rec, "probabilityOfOccurrence")?.toLowerCase()) {
    case "certain":
      return "observed";
    case "probable":
      return "likely";
    case "riskof":
      return "possible";
    case "improbable":
      return "unknown";
    default:
      return undefined;
  }
}

/**
 * Vehicles a measure applies to. Only the record's own applicability role
 * counts: vehicles obstructing the road or involved in an accident are
 * participants, and publishing them here would state that a closure applies to
 * the breakdown truck that caused it.
 */
export function vehiclesAffectedOf(rec: XmlObject): string[] | undefined {
  return datexApplicabilityVehicles(rec);
}

/**
 * DATEX sources whose applicability has been verified against a real capture
 * and may therefore publish normalized restriction evidence. A source is added
 * here only with its own reviewed records, units and comparator semantics —
 * never because the generic parser happens to recognize a similarly named leaf.
 */
export const RESTRICTION_CONTRACT_SOURCES = new Set(["nl-ndw-events"]);

export function restrictionDetailsFor(
  rec: XmlObject,
  src: SourceDescriptor,
  context: DatexRestrictionContext,
): RoadRestrictionDetailsV1 | undefined {
  if (!RESTRICTION_CONTRACT_SOURCES.has(src.id)) return undefined;
  return datexRestrictionDetails(rec, src, context);
}

/**
 * The legacy numeric `restrictions` array for a verified source, derived from
 * the normalized facts so it can never carry a dimension whose unit was not
 * established. An unsupported predicate stays absent here and visible as an
 * issue on the envelope.
 */
export function legacyRestrictionsOf(
  details: RoadRestrictionDetailsV1 | undefined,
): Restriction[] | undefined {
  if (!details) return undefined;
  const out: Restriction[] = [];
  for (const fact of details.facts) {
    if (fact.kind !== "dimension") continue;
    out.push({
      type: fact.dimension === "gross_weight" ? "weight" : fact.dimension,
      value: fact.value,
      unit: fact.unit,
      operator: fact.operator,
    });
  }
  return out.length > 0 ? out : undefined;
}

/** Dimension/weight restrictions (vehicleHeight/Width/Length, gross weight). */
export function dimensionRestrictionsOf(rec: XmlObject): Restriction[] | undefined {
  const out: Restriction[] = [];
  const dim = (name: string, type: string, unit: string) => {
    for (const context of valueContexts(rec, name)) {
      const raw = collectLeaf(context, name)[0];
      const n = raw != null ? Number(raw) : Number.NaN;
      if (!Number.isFinite(n)) continue;
      const operator = collectLeaf(context, "comparisonOperator")[0];
      out.push({
        type,
        value: n,
        unit,
        ...(operator ? { operator } : {}),
        raw: { value: raw, ...(operator ? { comparisonOperator: operator } : {}) },
      });
    }
  };
  dim("vehicleHeight", "height", "m");
  dim("vehicleWidth", "width", "m");
  dim("vehicleLength", "length", "m");
  // DATEX II defines grossVehicleWeight in tonnes (its `Tonnes` type).
  dim("grossVehicleWeight", "weight", "t");
  return out.length > 0 ? out : undefined;
}
