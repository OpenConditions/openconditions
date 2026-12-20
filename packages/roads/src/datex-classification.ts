import {
  getXmlChild,
  getXmlChildren,
  getXmlChildText,
  type XmlObject,
  xmlNodeToArray,
} from "@openconditions/datex2";
import type { Text } from "@openconditions/model";
import { DATEX2_V2, DATEX2_V3, datexDiscriminator } from "@openconditions/model-roads";
import {
  constrictionOf,
  delaysNode,
  detourOf,
  READ_VALIDITY_STATUSES,
  roadworksDurationTokenOf,
} from "./datex-effects.js";
import { isNonPublicComment, NON_PUBLIC_COMMENT_TYPES } from "./datex-restrictions.js";
import { DAYS, MONTHS } from "./datex-schedule.js";
import { multilingual, multilingualText, standardValues, text } from "./datex-xml.js";
import { type CoarseType, coarseType } from "./situation/classes.js";
import { entryOf } from "./situation/location.js";

export const RECORD_CLASSES = standardValues(DATEX2_V3.recordClasses, DATEX2_V2.recordClasses);
const CAUSE_TYPES = standardValues(DATEX2_V3.causeTypes, DATEX2_V2.causeTypes);
const SEVERITIES = standardValues(DATEX2_V3.severities, DATEX2_V2.severities);
const PROBABILITIES = standardValues(DATEX2_V3.probabilities, DATEX2_V2.probabilities);

type DiscriminatorTable = Readonly<Record<string, { values: readonly string[] }>>;
const DISCRIMINATOR_VALUES = new Map<string, ReadonlySet<string>>(
  [
    ...new Set([
      ...Object.keys(DATEX2_V3.discriminators),
      ...Object.keys(DATEX2_V2.discriminators),
    ]),
  ].map((cls) => [
    cls,
    standardValues(
      (DATEX2_V3.discriminators as DiscriminatorTable)[cls]?.values ?? [],
      (DATEX2_V2.discriminators as DiscriminatorTable)[cls]?.values ?? [],
    ),
  ]),
);

const ACTION_STATUSES = standardValues(
  DATEX2_V3.operatorActionStatuses,
  DATEX2_V2.operatorActionStatuses,
);
const COMPLIANCE_OPTIONS = standardValues(DATEX2_V3.complianceOptions, DATEX2_V2.complianceOptions);
const CONSTRICTION_TYPES = standardValues(
  DATEX2_V3.trafficConstrictionTypes,
  DATEX2_V2.trafficConstrictionTypes,
);
const TRAFFIC_TYPES = standardValues(DATEX2_V3.trafficTypes, DATEX2_V2.trafficTypes);
const MOBILITY_TYPES = standardValues(DATEX2_V3.mobilityTypes, DATEX2_V2.mobilityTypes);
const DIRECTIONS = standardValues(DATEX2_V3.directions, DATEX2_V2.directions);
const DELAY_BANDS = standardValues(DATEX2_V3.delayBands, DATEX2_V2.delayBands);
const DELAYS_TYPES = standardValues(DATEX2_V3.delaysTypes, DATEX2_V2.delaysTypes);
const ROADWORKS_SCALES = standardValues(DATEX2_V3.roadworksScales, DATEX2_V2.roadworksScales);
const ROADWORKS_DURATIONS = standardValues(
  DATEX2_V3.roadworksDurations,
  DATEX2_V2.roadworksDurations,
);
const SOURCE_TYPES = standardValues(DATEX2_V3.sourceTypes, DATEX2_V2.sourceTypes);
const XS_BOOLEANS = new Set(["true", "false", "1", "0"]);

/**
 * DATEX `commentType` values (v2 and v3) as the role the headline and
 * description choice reads; the other public ones are plain comments.
 */
const COMMENT_ROLES: Readonly<Record<string, string>> = {
  description: "description",
  roadworksName: "roadworksName",
};

/** Every `commentType` this reader knows, public or not. */
const COMMENT_TYPES = new Set([
  "description",
  "roadworksName",
  "locationDescriptor",
  "warning",
  "other",
  "abnormalLoadMovementNote",
  ...NON_PUBLIC_COMMENT_TYPES,
]);

/** One `generalPublicComment`: its best-language text, and every language it carries. */
interface PublicComment {
  type?: string;
  text: string;
  all: Text;
}

/**
 * The coarse type of a DATEX record class where it is not its classification's:
 * a management record's coarse type is its measure (a lane closure, a
 * rerouting, a speed limit) whatever the classification its cause gives it, and
 * the established reading of the vehicle and obstruction classes stays. Every
 * other class reads its coarse type from its classification.
 */
export const DATEX_COARSE: Readonly<Record<string, CoarseType>> = {
  Accident: coarseType("accident"),
  VehicleObstruction: coarseType("broken_down_vehicle"),
  GeneralObstruction: coarseType("obstruction"),
  InfrastructureDamageObstruction: { ...coarseType("hazard"), category: "incident" },
  EnvironmentalObstruction: { ...coarseType("hazard"), category: "incident" },
  RoadOrCarriagewayOrLaneManagement: coarseType("lane_closure"),
  ReroutingManagement: coarseType("detour"),
  SpeedManagement: coarseType("speed_restriction"),
  GeneralNetworkManagement: coarseType("other"),
  MaintenanceWorks: coarseType("roadworks"),
  ConstructionWorks: coarseType("roadworks"),
  AbnormalTraffic: coarseType("congestion"),
  PoorEnvironmentConditions: coarseType("weather"),
  PublicEvent: coarseType("public_event"),
  EquipmentOrSystemFault: coarseType("equipment_fault"),
};

function defaultHeadline(type: string): string {
  const labels: Record<string, string> = {
    accident: "Accident",
    congestion: "Traffic congestion",
    roadworks: "Road works",
    lane_closure: "Lane closure",
    road_closure: "Road closure",
    contraflow: "Contraflow",
    detour: "Detour",
    hazard: "Road hazard",
    weather: "Weather conditions",
    road_condition: "Road condition",
    obstruction: "Obstruction",
    broken_down_vehicle: "Broken down vehicle",
    public_event: "Public event",
    authority: "Police/checkpoint",
    speed_restriction: "Speed restriction",
    dimension_restriction: "Dimension restriction",
    equipment_fault: "Equipment fault",
    security: "Security incident",
    transit_disruption: "Transit disruption",
    other: "Traffic information",
  };
  return labels[type] ?? "Traffic information";
}

/** Human cause text (DATEX `cause/causeDescription`), a multilingual block. */
function causeDescriptionOf(rec: XmlObject): string | undefined {
  return multilingual(getXmlChild(getXmlChild(rec, "cause"), "causeDescription"), "en");
}

/**
 * All `<generalPublicComment>` entries on the record as `{ type, text }`. `type`
 * is the DATEX `commentExtension/commentExtended/commentType2` discriminator —
 * publishers like Straßen.NRW (Mobilithek) carry SEVERAL comments per record,
 * each a distinct field: e.g. `roadworksName` (the title), `roadworksType` (what
 * the work is), `routeRecommendation` (the diversion). `text` is the best
 * language match (preferred lang, else the first value), so non-English feeds
 * still resolve. Handles both a single element and a repeated array — the latter
 * is what broke the old single-node `multilingual()` lookup (it returned the
 * default headline for every multi-comment record).
 *
 * Without that extension, the comment's own `commentType` (v2 and v3) names
 * what it is where it says: a description, the works' name. A comment the
 * publisher marks as an internal or data-processing note is not for the
 * public; nothing downstream withholds a comment, so it is not read at all.
 */
function publicComments(rec: XmlObject, lang = "en"): PublicComment[] {
  const out: PublicComment[] = [];
  for (const gpc of getXmlChildren(rec, "generalPublicComment")) {
    const declared = getXmlChildText(gpc, "commentType");
    if (isNonPublicComment(gpc)) continue;
    const t = multilingual(gpc, lang);
    const all = multilingualText(gpc);
    if (!t || !all) continue;
    const type =
      getXmlChildText(
        getXmlChild(getXmlChild(gpc, "commentExtension"), "commentExtended"),
        "commentType2",
      ) ?? entryOf(COMMENT_ROLES, declared);
    out.push(type ? { type, text: t, all } : { text: t, all });
  }
  return out;
}

export interface DatexTextFields {
  sourceHeadline?: string;
  headlineText: string;
  headlineAll?: Text;
  descriptionText?: string;
  descriptionAll?: Text;
  otherComments: Array<{ type: "detour" | "public"; text: Text }>;
  detour?: string;
}

export function extractDatexTextFields(rec: XmlObject, type: string): DatexTextFields {
  const comments = publicComments(rec, "en");
  const typed = (re: RegExp) => comments.find((c) => c.type && re.test(c.type));
  const commentByType = (re: RegExp): string | undefined => typed(re)?.text;
  const fallbackComment = getXmlChild(rec, "comment");
  const fallbackAll = multilingualText(fallbackComment);
  const causeNode = getXmlChild(getXmlChild(rec, "cause"), "causeDescription");
  const causeAll = multilingualText(causeNode);
  const causeDesc = causeDescriptionOf(rec);
  // Prefer a name/title-typed comment as the headline; the work-type or any
  // other comment as the description; a route/diversion comment as the detour.
  // A comment that only says it is a description still leads, in document
  // order, where nothing names the situation.
  const headlineComment =
    typed(/name|title|head/i) ??
    comments.find((c) => !c.type || c.type === "description") ??
    comments[0];
  const sourceHeadline = headlineComment?.text ?? multilingual(fallbackComment, "en") ?? causeDesc;
  const headlineAll =
    headlineComment?.all ?? (multilingual(fallbackComment, "en") ? fallbackAll : causeAll);
  const headlineText = sourceHeadline ?? defaultHeadline(type);
  const descriptionComment =
    comments.find(
      (c) => c !== headlineComment && c.type !== undefined && /type|description|desc/i.test(c.type),
    ) ?? comments.find((c) => c !== headlineComment && c.text !== headlineText);
  const descriptionText =
    descriptionComment?.text ?? multilingual(fallbackComment, "en") ?? causeDesc;
  const descriptionAll =
    descriptionComment?.all ?? (multilingual(fallbackComment, "en") ? fallbackAll : causeAll);
  const detourComment = typed(/route|recommend|divers|detour|umleit/i);
  // Every comment the headline and description did not take stays a comment.
  const otherComments = comments
    .filter((c) => c !== headlineComment && c !== descriptionComment)
    .map((c) => ({
      type: c === detourComment ? ("detour" as const) : ("public" as const),
      text: c.all,
    }));
  const detour = commentByType(/route|recommend|divers|detour|umleit/i) ?? detourOf(rec);

  return {
    ...(sourceHeadline !== undefined ? { sourceHeadline } : {}),
    headlineText,
    ...(headlineAll !== undefined ? { headlineAll } : {}),
    ...(descriptionText !== undefined ? { descriptionText } : {}),
    ...(descriptionAll !== undefined ? { descriptionAll } : {}),
    otherComments,
    ...(detour !== undefined ? { detour } : {}),
  };
}

/**
 * How many enumerated values a kept record carries that the parser cannot
 * read: a discriminator, cause type, severity, probability, validity status,
 * operator action status, compliance, traffic constriction, traffic type or
 * direction, mobility, delay band or type, roadworks scale or duration,
 * source type or recurrence day or month outside both versions'
 * enumerations, or the `_extended` placeholder, whose meaning lives in an
 * extension schema the parser does not read, and a roadworks or source flag
 * that is no boolean. Each is published without; counting them keeps a
 * renamed or national value from reading as a quiet feed.
 */
export function unreadValuesOf(rec: XmlObject, recordClass: string, severity: string): number {
  let unread = 0;
  const check = (value: string | undefined, known: ReadonlySet<string>) => {
    if (value !== undefined && !known.has(value)) unread++;
  };
  const discriminator = datexDiscriminator(recordClass);
  const known = DISCRIMINATOR_VALUES.get(recordClass);
  if (discriminator !== undefined && known !== undefined) {
    for (const value of xmlNodeToArray(rec[discriminator])) check(text(value), known);
  }
  for (const cause of getXmlChildren(rec, "cause")) {
    check(getXmlChildText(cause, "causeType"), CAUSE_TYPES);
  }
  for (const comment of getXmlChildren(rec, "generalPublicComment")) {
    check(getXmlChildText(comment, "commentType"), COMMENT_TYPES);
  }
  check(severity.trim() || undefined, SEVERITIES);
  check(getXmlChildText(rec, "probabilityOfOccurrence"), PROBABILITIES);
  check(text(getXmlChild(rec, "validity")?.["validityStatus"]), READ_VALIDITY_STATUSES);
  check(text(rec["operatorActionStatus"]), ACTION_STATUSES);
  check(getXmlChildText(rec, "complianceOption"), COMPLIANCE_OPTIONS);
  check(constrictionOf(rec), CONSTRICTION_TYPES);
  for (const value of xmlNodeToArray(rec["applicableForTrafficType"])) {
    check(text(value), TRAFFIC_TYPES);
  }
  for (const value of xmlNodeToArray(rec["applicableForTrafficDirection"])) {
    check(text(value), DIRECTIONS);
  }
  check(getXmlChildText(getXmlChild(rec, "mobility"), "mobilityType"), MOBILITY_TYPES);
  const delays = delaysNode(rec);
  check(getXmlChildText(delays, "delayBand"), DELAY_BANDS);
  check(getXmlChildText(delays, "delaysType"), DELAYS_TYPES);
  check(getXmlChildText(rec, "roadworksScale"), ROADWORKS_SCALES);
  check(roadworksDurationTokenOf(rec), ROADWORKS_DURATIONS);
  check(getXmlChildText(rec, "urgentRoadworks"), XS_BOOLEANS);
  check(getXmlChildText(rec, "underTraffic"), XS_BOOLEANS);
  const source = getXmlChild(rec, "source");
  check(getXmlChildText(source, "sourceType"), SOURCE_TYPES);
  check(getXmlChildText(source, "reliable"), XS_BOOLEANS);
  const timeSpec = getXmlChild(getXmlChild(rec, "validity"), "validityTimeSpecification");
  for (const period of [
    ...getXmlChildren(timeSpec, "validPeriod"),
    ...getXmlChildren(timeSpec, "exceptionPeriod"),
  ]) {
    for (const recurrence of getXmlChildren(period, "recurringDayWeekMonthPeriod")) {
      for (const day of xmlNodeToArray(recurrence["applicableDay"])) check(text(day), DAYS);
      for (const month of xmlNodeToArray(recurrence["applicableMonth"])) {
        check(text(month), MONTHS);
      }
    }
  }
  return unread;
}
