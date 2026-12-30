import type { Effect, InformationSource, SituationClass } from "@openconditions/model";
import {
  DATEX2_FAULTY_EQUIPMENT,
  DATEX2_RECORDS,
  DATEX2_SEVERITIES,
} from "@openconditions/model-roads";
import type { ExportDiagnosticSink, ProjectionDiagnostics } from "./export-diagnostics.js";
import { isAffirmativeLaneClosure, ROAD_CLOSURE_SCOPES } from "./road-management.js";
import { posList } from "./situation-datex-location.js";
import {
  camelCase,
  type DatexComment,
  type DatexRec,
  type DatexText,
  datexString,
  datexText,
  multilingual,
  ownEntry,
} from "./situation-datex-xml.js";

const SEVERITY: Readonly<Record<string, string>> = {
  none: "none",
  minor: "low",
  moderate: "medium",
  major: "high",
  critical: "highest",
};

/** DATEX II v3 `SeverityEnum` values. */
const DATEX_SEVERITIES = new Set(["highest", "high", "medium", "low", "lowest", "none", "unknown"]);

/**
 * A severity as DATEX `severity`: its label's value, or DATEX's own `unknown`
 * where a source declared it unknown. A severity nobody stated is not written.
 */
export function severityOf(severity: DatexRec | undefined): string | undefined {
  const label = String(severity?.["label"]);
  const raw = severity?.["declaredRaw"];
  // A value a source declared in DATEX's own words is written as it was:
  // `lowest` and `low` are both a minor rating.
  if (
    severity?.["source"] === "declared" &&
    typeof raw === "string" &&
    DATEX_SEVERITIES.has(raw) &&
    ownEntry(DATEX2_SEVERITIES, raw) === label
  )
    return raw;
  if (label === "unknown") return raw !== undefined ? "unknown" : undefined;
  return ownEntry(SEVERITY, label);
}

const CLOSURE_BY_SCOPE: Readonly<Record<string, string>> = {
  carriageway: "carriagewayClosures",
};

/** DATEX distinguishes an entry from an exit. A connector or an unspecified
 * ramp supports neither instruction and must never fall back to roadClosed. */
function rampCode(location: DatexRec): string | undefined {
  const roads = (location["roads"] as DatexRec[] | undefined) ?? [];
  const sides = new Set(roads.map((r) => r["carriageway"]).filter((side) => side !== undefined));
  if (sides.size !== 1) return undefined;
  if (sides.has("entry")) return "ReroutingManagement:doNotUseEntry";
  if (sides.has("exit")) return "ReroutingManagement:doNotUseExit";
  return undefined;
}

/** The `Class:discriminator` code DATEX has for an effect, if any. */
export function effectCode(effect: Effect, place: DatexRec): string | undefined {
  switch (effect.kind) {
    case "closure":
      if (effect.scope === "ramp") return rampCode(place);
      if (!ROAD_CLOSURE_SCOPES.has(effect.scope)) return undefined;
      return `RoadOrCarriagewayOrLaneManagement:${CLOSURE_BY_SCOPE[effect.scope] ?? "roadClosed"}`;
    case "lane_restriction":
      if (effect.vehicleImpact === "intermittent_stops")
        return "RoadOrCarriagewayOrLaneManagement:intermittentShortTermClosures";
      if (effect.vehicleImpact === "all_lanes_closed") {
        return "RoadOrCarriagewayOrLaneManagement:roadClosed";
      }
      // A lane closure measure with every lane open states no lane restricted,
      // as the publishers who report one write it.
      if (
        effect.vehicleImpact === "all_lanes_open" &&
        (effect.lanesRestricted ?? effect.lanesClosed ?? 0) === 0
      ) {
        return "RoadOrCarriagewayOrLaneManagement:laneClosures";
      }
      return isAffirmativeLaneClosure(effect)
        ? "RoadOrCarriagewayOrLaneManagement:laneClosures"
        : "RoadOrCarriagewayOrLaneManagement:other";
    case "contraflow":
      return "RoadOrCarriagewayOrLaneManagement:contraflow";
    case "speed_limit":
      return "SpeedManagement:speedRestrictionInOperation";
    case "detour":
      return "ReroutingManagement:followDiversionSigns";
    // "The road is closed to vehicles with the specified characteristics":
    // DATEX's form of a ban on some vehicles.
    case "access":
      return effect.mode === "prohibited"
        ? "RoadOrCarriagewayOrLaneManagement:roadClosed"
        : undefined;
    default:
      return undefined;
  }
}

/**
 * Nature records the reader takes as closing the road themselves: a movable
 * bridge open to shipping, traffic held. A closure of the whole road at the
 * situation's place is what they already say.
 */
const CLOSING_NATURES = new Set([
  "GeneralNetworkManagement:bridgeSwingInOperation",
  "GeneralNetworkManagement:trafficHeld",
]);

export function closedByNature(effect: Effect, natureCode: string | undefined): boolean {
  return (
    natureCode !== undefined &&
    CLOSING_NATURES.has(natureCode) &&
    effect.kind === "closure" &&
    effect.scope === "road"
  );
}

/**
 * What an effect says about the record's impact: its lanes. DATEX counts the
 * lanes restricted fully or partially, so closed lanes are restricted ones
 * where no count of restricted lanes is known, none where every lane is open,
 * and the lanes that remain fully operational as stated. The total travels
 * with the location's carriageway.
 */
export function effectImpact(effect: Effect): DatexRec {
  if (effect.kind !== "lane_restriction") return {};
  const impact: DatexRec = {};
  const restricted =
    effect.lanesRestricted ??
    effect.lanesClosed ??
    (effect.vehicleImpact === "all_lanes_open" ? 0 : undefined);
  if (restricted !== undefined) impact["sit:numberOfLanesRestricted"] = restricted;
  if (effect.lanesOperational !== undefined) {
    impact["sit:numberOfOperationalLanes"] = effect.lanesOperational;
  }
  return impact;
}

/**
 * What an effect adds after its record's discriminator: a speed, or a
 * diversion's description and route.
 */
export function effectDetail(effect: Effect, diagnostics: ProjectionDiagnostics): DatexRec {
  if (effect.kind === "speed_limit") return { "sit:temporarySpeedLimit": effect.limit.value };
  if (effect.kind !== "detour") return {};
  const route = effect.geometry?.type === "LineString" ? effect.geometry.coordinates : undefined;
  return {
    ...(effect.description?.length
      ? {
          "sit:reroutingItineraryDescription": multilingual(
            datexText(
              effect.description,
              diagnostics,
              `${diagnostics.effectPath(effect)}/description`,
            ),
          ),
        }
      : {}),
    ...(route
      ? {
          "sit:alternativeRoute": {
            "@_xsi:type": "loc:ItineraryByIndexedLocations",
            "loc:locationContainedInItinerary": {
              "@_index": 0,
              "loc:location": {
                "@_xsi:type": "loc:LinearLocation",
                "loc:gmlLineString": { "loc:posList": posList(route as [number, number][]) },
              },
            },
          },
        }
      : {}),
  };
}

/** The kernel's delay bands, delay types and roadworks duration classes, as DATEX writes them. */
const DELAY_BAND: Readonly<Record<string, string>> = {
  negligible: "negligible",
  up_to_ten_minutes: "upToTenMinutes",
  between_ten_minutes_and_thirty_minutes: "betweenTenMinutesAndThirtyMinutes",
  between_thirty_minutes_and_one_hour: "betweenThirtyMinutesAndOneHour",
  between_one_hour_and_three_hours: "betweenOneHourAndThreeHours",
  between_three_hours_and_six_hours: "betweenThreeHoursAndSixHours",
  longer_than_six_hours: "longerThanSixHours",
};

const DELAYS_TYPE: Readonly<Record<string, string>> = {
  delays: "delays",
  delays_of_uncertain_duration: "delaysOfUncertainDuration",
  long_delays: "longDelays",
  very_long_delays: "veryLongDelays",
};

const ROADWORKS_DURATION: Readonly<Record<string, string>> = {
  long_term: "longTerm",
  medium_term: "mediumTerm",
  short_term: "shortTerm",
};

/** What a delay effect adds to the leading record. */
export interface DelaySupplement {
  /** `delays`, in schema order: band, description and length. */
  delays?: DatexRec;
  /** `capacityRemaining`, a percentage. */
  capacity?: number;
  /** `queueLength` in metres, which only an abnormal traffic record states. */
  queueLength?: number;
}

/** A delay effect as the DATEX elements that state it. */
export function supplementOf(effect: Extract<Effect, { kind: "delay" }>): DelaySupplement {
  const delays: DatexRec = {
    ...(effect.delayBand !== undefined ? { "sit:delayBand": DELAY_BAND[effect.delayBand] } : {}),
    ...(effect.delayType !== undefined ? { "sit:delaysType": DELAYS_TYPE[effect.delayType] } : {}),
    ...(effect.delay !== undefined ? { "sit:delayTimeValue": effect.delay.value } : {}),
  };
  return {
    ...(Object.keys(delays).length > 0 ? { delays } : {}),
    ...(effect.capacityRemainingPct !== undefined ? { capacity: effect.capacityRemainingPct } : {}),
    ...(effect.queueLength !== undefined ? { queueLength: effect.queueLength.value } : {}),
  };
}

/**
 * The works' own elements of a roadworks nature record, in schema order:
 * duration class, scale, whether under traffic, whether urgent.
 */
export function worksOf(details: DatexRec | undefined): DatexRec {
  if (details?.["kind"] !== "roadworks") return {};
  const durationClass = details["durationClass"];
  const scale = details["scale"];
  return {
    ...(typeof durationClass === "string" && ROADWORKS_DURATION[durationClass]
      ? { "sit:roadworksDurationClassification": ROADWORKS_DURATION[durationClass] }
      : {}),
    ...(typeof scale === "string" ? { "sit:roadworksScale": scale } : {}),
    ...(typeof details["underTraffic"] === "boolean"
      ? { "sit:underTraffic": details["underTraffic"] }
      : {}),
    ...(typeof details["urgent"] === "boolean" ? { "sit:urgentRoadworks": details["urgent"] } : {}),
  };
}

/** The situation's informant as DATEX `source`, in schema order. */
export function sourceOf(
  provenance: DatexRec | undefined,
  diagnostics: ProjectionDiagnostics,
): DatexRec | undefined {
  const s = provenance?.["informationSource"] as InformationSource | undefined;
  if (s === undefined) return undefined;
  const path = "/provenance/informationSource";
  const out: DatexRec = {
    ...(s.country !== undefined ? { "com:sourceCountry": s.country.toLowerCase() } : {}),
    ...(s.id !== undefined
      ? { "com:sourceIdentification": datexString(s.id, diagnostics, `${path}/id`) }
      : {}),
    ...(s.name !== undefined
      ? {
          "com:sourceName": multilingual(datexText(s.name, diagnostics, `${path}/name`)),
        }
      : {}),
    ...(s.type !== undefined ? { "com:sourceType": camelCase(s.type) } : {}),
    ...(s.reliable !== undefined ? { "com:reliable": s.reliable } : {}),
  };
  return Object.keys(out).length > 0 ? out : undefined;
}

/** DATEX `DirectionEnum` values for a compass point. */
const COMPASS_BOUND: Readonly<Record<string, string>> = {
  N: "northBound",
  NE: "northEastBound",
  E: "eastBound",
  SE: "southEastBound",
  S: "southBound",
  SW: "southWestBound",
  W: "westBound",
  NW: "northWestBound",
};

/** DATEX `DirectionEnum` values an effect's direction keeps as its text. */
const DIRECTION_WORDS = new Set([
  "allDirections",
  "bothWays",
  "clockwise",
  "anticlockwise",
  "innerRing",
  "outerRing",
  "inboundTowardsTown",
  "outboundFromTown",
]);

/**
 * An effect's own direction as `applicableForTrafficDirection`: a compass
 * heading, or one of the axisless DATEX directions it keeps as its text. A
 * direction along a reference axis is not, as the export's point locations
 * carry no axis for it to align with.
 */
export function trafficDirectionOf(effect: Effect): string | undefined {
  const d = effect.direction;
  if (d === undefined) return undefined;
  if (d.basis === "compass" && d.compass !== undefined) return COMPASS_BOUND[d.compass];
  if (d.basis === "text" && d.text !== undefined && DIRECTION_WORDS.has(d.text)) return d.text;
  return undefined;
}

/** The DATEX record a classification has of its own: subtype's, else type's. */
export function natureRecordCode(c: SituationClass, place: DatexRec): string | undefined {
  if (c.kind === "closure" && c.subtype === "ramp") return rampCode(place);
  const type = `${c.kind}.${c.type}`;
  const code = c.subtype ? DATEX2_RECORDS[`${type}.${c.subtype}`] : undefined;
  return (code ?? DATEX2_RECORDS[type]) || undefined;
}

/** What a nature record names beyond its discriminator: a fault's equipment. */
export function natureDetail(c: SituationClass, code: string): DatexRec {
  if (!code.startsWith("EquipmentOrSystemFault")) return {};
  const equipment = DATEX2_FAULTY_EQUIPMENT[`${c.kind}.${c.type}.${c.subtype}`] ?? "other";
  return { "sit:faultyEquipmentOrSystemType": equipment };
}

/**
 * The situation's text as the leading record's public comments, in the order
 * the reader takes them back: the headline, then the description, then every
 * other public comment. Comments that are not for the public stay out, and
 * text that would take the place of a headline or description it is not
 * stays out with them.
 */
export function publicCommentsOf(
  situation: DatexRec,
  diagnostics: ProjectionDiagnostics,
): { comments: DatexComment[] } {
  const headline = situation["headline"] as DatexText | undefined;
  const description = situation["description"] as DatexText | undefined;
  const comments =
    (situation["comments"] as { type?: string; text: DatexText }[] | undefined) ?? [];
  const out: DatexComment[] = headline?.length
    ? [{ text: datexText(headline, diagnostics, "/headline") }]
    : [];
  const omit = (path: string, reason: string) =>
    diagnostics.emit("field_not_exported", "field", "omitted", path, reason);
  // The description says what it is (`commentType`), so it reads back as one
  // even where it repeats the headline.
  if (description?.length) {
    if (out.length > 0)
      out.push({
        text: datexText(description, diagnostics, "/description"),
        type: "description",
      });
    else omit("/description", "Without a headline, the description would be read back as one.");
  }
  for (const [i, c] of comments.entries()) {
    if (c.type === "operator" || c.type === "internal")
      omit(`/comments/${i}`, "A comment that is not for the public is not published.");
    else if (out.length < 2)
      omit(
        `/comments/${i}`,
        "Without a headline and a description of their own, a comment would be read back as one of them.",
      );
    else out.push({ text: datexText(c.text, diagnostics, `/comments/${i}/text`) });
  }
  return { comments: out };
}

type Relation = { ref: { class?: string; id?: string }; relation: string };

/** Whether DATEX states a relation: one to a situation that says only that it is related. */
const isRelatedSituation = (r: Relation) =>
  r.relation === "related" && r.ref.class === "situation" && typeof r.ref.id === "string";

/**
 * The situations a situation is related to, as DATEX `relatedSituation`
 * references to their ids in the publication. A relation of any other kind
 * has no DATEX form and is reported.
 */
export function relatedSituationsOf(
  situation: DatexRec,
  report?: ExportDiagnosticSink,
): DatexRec[] {
  const relations = (situation["relations"] as Relation[] | undefined) ?? [];
  for (const [i, r] of relations.entries())
    if (!isRelatedSituation(r))
      report?.({
        situationId: String(situation["id"]),
        code: "field_not_exported",
        scope: "field",
        disposition: "omitted",
        path: `/relations/${i}`,
        message: "DATEX relates situations without saying how; only a plain relation is written.",
      });
  return relations.filter(isRelatedSituation).map((r) => ({
    "sit:objectReference": { "@_targetClass": "sit:Situation", "@_id": r.ref.id },
  }));
}
