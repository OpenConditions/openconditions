import { haversineMeters, orderedLine } from "@openconditions/core";
import type { Effect, Registry, SituationClass, Validity } from "@openconditions/model";
import { effectSemantics, hasOwnPlace } from "./effect-semantics.js";
import { type ExportDiagnosticSink, ProjectionDiagnostics } from "./export-diagnostics.js";
import {
  definesManagementNature,
  omittedPath,
  type ProjectionEffect,
  projectionEffects,
  projectionStateAt,
  sameInterval,
} from "./export-validity.js";
import { isAffirmativeLaneClosure, ROAD_CLOSURE_SCOPES } from "./road-management.js";
import { buildXmlDocument, xmlIdPart } from "./xml.js";

type Rec = Record<string, unknown>;

/**
 * TraFF (Traffic Feed Format) v0.8 emitter — the interop format the FOSS nav
 * ecosystem (CoMaps, Navit) reads. Spec: https://traffxml.gitlab.io/. Each
 * situation becomes one `<message>`: its nature through the registry's TraFF
 * crosswalk, then one event per effect that restricts traffic (TraFF's
 * cause-and-effect multi-event model), with the effect's quantifiers.
 * Coordinates are "lat lon", space-separated.
 *
 * TraFF cannot say which vehicles an event applies to, so a situation with
 * any vehicle-specific effect is left out rather than published as applying
 * to everyone. Ended effects are left out; an effect whose window could not
 * be read is too. Explicit directions without representable travel order are
 * withheld; absent direction metadata uses TraFF's bidirectional default.
 */

export interface TraffOptions {
  /** Only for clients that honour a shorter event length within a longer location. */
  includePartialSpeedLimits?: boolean;
  /** Current, unique graph matches in source travel order, by situation ID and revision. */
  matchedDirections?: ReadonlyMap<string, number>;
}

type Directionality = "ONE_DIRECTION" | "BOTH_DIRECTIONS";

export interface TraffEvent {
  cls: string;
  type: string;
  quantifiers?: Record<string, number | string>;
  /** A signed detour: follow the diversion signs, as supplementary info. */
  diversion?: true;
}

/** TraFF 0.8 event classes whose names contain an underscore themselves. */
const COMPOUND_CLASSES = ["AUDIO_BROADCAST", "EQUIPMENT_STATUS", "TRAVEL_TIME"] as const;

/** The class an event type belongs to: the type's prefix (`EQUIPMENT_STATUS_TRAFFIC_LIGHTS_NOT_WORKING`). */
const traffEventClass = (type: string): string =>
  COMPOUND_CLASSES.find((cls) => type.startsWith(`${cls}_`)) ?? type.slice(0, type.indexOf("_"));

const event = (type: string, quantifiers?: Record<string, number | string>): TraffEvent => ({
  cls: traffEventClass(type),
  type,
  ...(quantifiers && Object.keys(quantifiers).length > 0 ? { quantifiers } : {}),
});

/**
 * Closures with an event of their own in TraFF 0.8. The event list also names
 * bridge and tunnel closures, but no released version includes them and the
 * reference reader takes them as invalid, so those are plain closures.
 */
const CLOSURE_BY_SCOPE: Readonly<Record<string, string>> = {
  carriageway: "RESTRICTION_CARRIAGEWAY_CLOSED",
  ramp: "RESTRICTION_RAMP_CLOSED",
};

/** The kernel's delay descriptions as TraFF's delay events. */
const DELAY_EVENTS: Readonly<Record<string, string>> = {
  delays: "DELAY_DELAY",
  delays_of_uncertain_duration: "DELAY_UNCERTAIN_DURATION",
  long_delays: "DELAY_LONG_DELAY",
  very_long_delays: "DELAY_VERY_LONG_DELAY",
};

/** TraFF 0.8 q_duration is whole minutes, written as hours:minutes. */
function delayDuration(effect: Effect, diagnostics: ProjectionDiagnostics): string | undefined {
  if (effect.kind !== "delay" || !effect.delay) return undefined;
  const seconds = effect.delay.value;
  const minutes = Math.round(seconds / 60);
  const path = `${diagnostics.effectPath(effect)}/delay`;
  if (
    effect.delay.unit !== "s" ||
    !Number.isFinite(seconds) ||
    seconds < 0 ||
    !Number.isSafeInteger(minutes) ||
    (seconds > 0 && minutes === 0)
  ) {
    diagnostics.emit(
      "field_not_exported",
      "field",
      "omitted",
      path,
      "This delay duration cannot be represented in TraFF's whole-minute precision; queue length can still be exported.",
      effect,
    );
    return undefined;
  }
  if (seconds !== minutes * 60)
    diagnostics.emit(
      "field_precision_reduced",
      "field",
      "reduced",
      path,
      "TraFF rounds this delay duration to the nearest whole minute.",
      effect,
    );
  return `${Math.floor(minutes / 60)}:${String(minutes % 60).padStart(2, "0")}`;
}

/**
 * A speed or a length as TraFF quantifies it: a whole non-negative number. A
 * value the model holds but TraFF cannot write as one (negative, or so large
 * JavaScript writes it with an exponent) is left out of the event.
 */
function wholeQuantifier(
  value: number,
  effect: Effect,
  diagnostics: ProjectionDiagnostics,
  path: string,
): number | undefined {
  const n = Math.round(value);
  if (Number.isSafeInteger(n) && n >= 0) return n;
  diagnostics.emit(
    "field_not_exported",
    "field",
    "omitted",
    path,
    "TraFF quantifies with whole non-negative numbers; this value is not exported.",
    effect,
  );
  return undefined;
}

/** The TraFF event an effect states, if it restricts traffic. */
function effectEvent(effect: Effect, diagnostics: ProjectionDiagnostics): TraffEvent | undefined {
  switch (effect.kind) {
    case "closure":
      if (!ROAD_CLOSURE_SCOPES.has(effect.scope)) return undefined;
      return event(CLOSURE_BY_SCOPE[effect.scope] ?? "RESTRICTION_CLOSED");
    case "lane_restriction":
      if (effect.vehicleImpact === "all_lanes_closed") return event("RESTRICTION_CLOSED");
      if (effect.vehicleImpact === "all_lanes_open") return undefined;
      if (effect.vehicleImpact === "narrowed") return event("RESTRICTION_NARROW_LANES");
      if (effect.vehicleImpact === "intermittent_stops")
        return event("RESTRICTION_INTERMITTENT_CLOSURES");
      if (effect.vehicleImpact === "alternating_one_way")
        return event("RESTRICTION_SINGLE_ALTERNATE_LINE_TRAFFIC");
      if (effect.vehicleImpact === "temporary_traffic_signal")
        return event("CONSTRUCTION_TEMP_TRAFFIC_LIGHT");
      return event(
        isAffirmativeLaneClosure(effect) ? "RESTRICTION_LANE_CLOSED" : "RESTRICTION_RESTRICTIONS",
      );
    case "contraflow":
      return event("RESTRICTION_CONTRAFLOW");
    case "speed_limit": {
      const path = `${diagnostics.effectPath(effect)}/limit`;
      const speed = wholeQuantifier(effect.limit.value, effect, diagnostics, path);
      return event("RESTRICTION_SPEED_LIMIT", {
        ...(speed !== undefined ? { speed } : {}),
        ...(effect.partialLength ? { length: effect.partialLength.value } : {}),
      });
    }
    case "delay": {
      const duration = delayDuration(effect, diagnostics);
      const path = diagnostics.effectPath(effect);
      const length =
        effect.queueLength &&
        wholeQuantifier(effect.queueLength.value, effect, diagnostics, `${path}/queueLength`);
      // TraFF has an event for each way of describing delays, but only a
      // length quantifies DELAY_DELAY: a stated length keeps it, and the
      // description goes; none of TraFF's events says a band.
      const described =
        duration === undefined && effect.delayType !== undefined
          ? DELAY_EVENTS[effect.delayType]
          : undefined;
      if (effect.delayType !== undefined && effect.delayType !== "delays" && !described)
        diagnostics.emit(
          "field_not_exported",
          "field",
          "omitted",
          `${path}/delayType`,
          "TraFF states this delay by its length; its description is not exported beside it.",
          effect,
        );
      if (effect.delayBand !== undefined)
        diagnostics.emit(
          "field_not_exported",
          "field",
          "omitted",
          `${path}/delayBand`,
          "TraFF has no event or quantifier for a band of delay.",
          effect,
        );
      return event(described ?? "DELAY_DELAY", {
        ...(length !== undefined ? { length } : {}),
        ...(duration !== undefined ? { q_duration: duration } : {}),
      });
    }
    default:
      return undefined;
  }
}

function urgencyOf(severity: unknown): string {
  const label = (severity as { label?: string } | undefined)?.label;
  if (label === "critical") return "X_URGENT";
  if (label === "major") return "URGENT";
  return "NORMAL";
}

const ROAD_CLASSES: Record<string, string> = {
  motorway: "MOTORWAY",
  trunk: "TRUNK",
  primary: "PRIMARY",
  secondary: "SECONDARY",
  tertiary: "TERTIARY",
};

/**
 * Signed decimal with explicit "+" for non-negatives, matching the TraFF
 * examples. JavaScript writes a number closer to zero than 1e-6 in exponent
 * notation, which is not a decimal TraFF readers take, so such a coordinate
 * is written out in full.
 */
function fmtNum(n: number): string {
  const abs = Math.abs(n);
  const digits = abs > 0 && abs < 1e-6 ? abs.toFixed(20).replace(/\.?0+$/, "") : String(abs);
  return `${n < 0 && digits !== "0" ? "-" : "+"}${digits}`;
}

function coordText([lon, lat]: [number, number]): string {
  return `${fmtNum(lat)} ${fmtNum(lon)}`;
}

function positions(geometry: unknown): [number, number][] {
  const out: [number, number][] = [];
  const walk = (c: unknown): void => {
    if (!Array.isArray(c)) return;
    if (typeof c[0] === "number" && typeof c[1] === "number") out.push([c[0], c[1]]);
    else for (const x of c) walk(x);
  };
  const g = geometry as { type?: string; coordinates?: unknown; geometries?: unknown[] } | null;
  if (g?.type === "GeometryCollection")
    for (const part of g.geometries ?? []) out.push(...positions(part));
  else walk(g?.coordinates);
  return out;
}

/** The first text of a localised Text. */
const firstText = (text: unknown) => (text as { text: string }[] | undefined)?.[0]?.text;

// TraFF LOW_RES specifically describes a waypoint table. Generic approximate
// coordinates (including device positions) do not have those semantics.
function tablePlace(location: Rec): boolean {
  if (location["fuzziness"] !== "low_res" || location["geometryOrigin"] !== "tmc_table")
    return false;
  const geometry = location["geometry"] as { type?: string } | undefined;
  return geometry?.type === "Point" || orderedLine(geometry) !== undefined;
}

type Bounds = [west: number, south: number, east: number, north: number];

function buildLocation(
  situation: Rec,
  diagnostics: ProjectionDiagnostics,
  directionality: Directionality,
  path: string,
  effect?: Effect,
) {
  const location = situation["location"] as Rec;
  const road = (location["roads"] as Rec[] | undefined)?.[0];
  const loc: Record<string, unknown> = {};
  const name = firstText(road?.["name"]);
  if (name) loc["@_road_name"] = name;
  if (typeof road?.["ref"] === "string") loc["@_road_ref"] = road["ref"];
  const roadClass = ROAD_CLASSES[String(road?.["class"])];
  if (roadClass) loc["@_road_class"] = roadClass;
  const direction = location["direction"] as Rec | undefined;
  // A source-axis direction is not GeoJSON coordinate order. TraFF has no
  // unknown direction, and omitting directionality would assert both directions.
  if (
    directionality !== "ONE_DIRECTION" &&
    direction !== undefined &&
    direction["value"] !== "both"
  ) {
    diagnostics.emit(
      "unrepresentable_direction",
      "message",
      "withheld",
      `${effect && effect.location?.direction === undefined ? "/location" : path}/direction`,
      "This message is withheld: TraFF travel order cannot be inferred from this direction.",
      effect,
    );
    return undefined;
  }
  loc["@_directionality"] = directionality;
  const geometry = location["geometry"] as { type?: string } | null;
  const linear = geometry?.type === "LineString" || geometry?.type === "MultiLineString";
  const pts = linear ? orderedLine(geometry) : positions(geometry);
  if (!pts) {
    diagnostics.emit(
      "unrepresentable_geometry",
      "message",
      "withheld",
      `${path}/geometry`,
      "TraFF needs one continuous, open line in source order.",
      effect,
    );
    return undefined;
  }
  if (location["fuzziness"] === "low_res") {
    // An effect may supply just a geometry. Its coordinates cannot inherit
    // a table reference from a different place.
    if (effect && effect.location?.fuzziness === undefined) {
      diagnostics.emit(
        "coarse_location",
        "message",
        "withheld",
        `${path}/fuzziness`,
        "The effect has its own geometry without a precision for that place.",
        effect,
      );
      return undefined;
    }
    loc["@_fuzziness"] = "LOW_RES";
  }
  const firstPt = pts[0];
  const lastPt = pts.at(-1);
  if (linear && firstPt !== undefined && lastPt !== undefined) {
    const from: Record<string, unknown> = { "#text": coordText(firstPt) };
    if (typeof road?.["from"] === "string") from["@_junction_name"] = road["from"];
    const to: Record<string, unknown> = { "#text": coordText(lastPt) };
    if (typeof road?.["to"] === "string") to["@_junction_name"] = road["to"];
    if (pts.length > 2)
      diagnostics.emit(
        "geometry_to_endpoints",
        "field",
        "reduced",
        `${path}/geometry`,
        "Only the first and last line coordinates are exported; intermediate geometry is omitted.",
        effect,
      );
    loc["from"] = from;
    loc["to"] = to;
  } else if (firstPt !== undefined) {
    if (geometry?.type !== "Point")
      diagnostics.emit(
        "geometry_to_point",
        "field",
        "reduced",
        `${path}/geometry`,
        "This geometry is exported as its first coordinate only.",
        effect,
      );
    loc["at"] = coordText(firstPt);
  } else {
    diagnostics.emit(
      "missing_geometry",
      "message",
      "withheld",
      `${path}/geometry`,
      "This message is withheld: no usable coordinate is available.",
      effect,
    );
    return undefined;
  }
  // TraFF allows the detailed geometry envelope, including bends omitted
  // from the wire location. Keep this metadata out of the XML object.
  const bounds: Bounds = [180, 90, -180, -90];
  for (const [lon, lat] of pts) {
    bounds[0] = Math.min(bounds[0], lon);
    bounds[1] = Math.min(bounds[1], lat);
    bounds[2] = Math.max(bounds[2], lon);
    bounds[3] = Math.max(bounds[3], lat);
  }
  // Snapshot XML historically omits minor roads' class. Subscriptions need
  // to distinguish a known minor road from an unclassified message.
  const minor = ["local", "service", "other"].includes(String(road?.["class"]));
  return { xml: loc, bounds, roadClass: minor ? "OTHER" : roadClass };
}

/** The events of `effects` in force or scheduled at `at`, appended to `out`. */
function effectEvents(
  effects: ProjectionEffect[],
  at: Date,
  out: TraffEvent[],
  diagnostics: ProjectionDiagnostics,
) {
  let diversion = false;
  let seen: Set<string> | undefined;
  const byType = new Map<string, { effect: Effect; semantics: string }[]>();
  for (const context of effects) {
    const { effect, validity } = context;
    const projected = projectionStateAt(context, at);
    const { state } = projected;
    const path = diagnostics.effectPath(effect);
    if (state === "ended" || state === "unknown") {
      diagnostics.emit(
        state === "ended" ? "effect_ended" : "effect_time_unknown",
        "effect",
        "omitted",
        omittedPath(context, projected, path),
        `This effect is not exported at the evaluation instant: ${state}.`,
        effect,
      );
      continue;
    }
    // TraFF 0.8 has no note that a diversion is merely in operation; it can
    // only tell drivers to follow the diversion signs.
    if (effect.kind === "detour" && effect.signed === true) diversion = true;
    else if (effect.kind === "detour")
      diagnostics.emit(
        "field_not_exported",
        "field",
        "omitted",
        `${path}/signed`,
        "TraFF 0.8 can only tell drivers to follow diversion signs; this detour is not stated to be signed.",
        effect,
      );
    const e = effectEvent(effect, diagnostics);
    if (!e && effect.kind !== "detour")
      diagnostics.emit(
        "unsupported_effect",
        "effect",
        "omitted",
        `${path}/kind`,
        "This effect has no TraFF event mapping in the current emitter.",
        effect,
      );
    if (!e) continue;
    const prior = byType.get(e.type) ?? [];
    const semantics = effectSemantics(effect, validity);
    prior.push({ effect, semantics });
    byType.set(e.type, prior);
    // Keep every effect for conflict checks, even when the wire events are identical.
    if (out.length > 0) {
      seen ??= new Set(out.map((item) => JSON.stringify(item)));
      const key = JSON.stringify(e);
      if (seen.has(key)) continue;
      seen.add(key);
    }
    out.push(e);
  }
  let conflict = false;
  for (const [type, entries] of byType) {
    // Delay pairs remain independent observations (not competing restrictions).
    if (type.startsWith("DELAY_") || new Set(entries.map((e) => e.semantics)).size < 2) continue;
    conflict = true;
    for (const { effect } of entries)
      diagnostics.emit(
        "conflicting_effects",
        "message",
        "withheld",
        diagnostics.effectPath(effect),
        "This message is withheld: same-type restrictions differ in value or context and cannot be safely collapsed into one TraFF event.",
        effect,
      );
  }
  if (conflict) return [];
  if (diversion && out[0]) out[0] = { ...out[0], diversion: true };
  return out;
}

// TraFF 0.8 §2.9. A shorter restriction can lie anywhere between the
// endpoints. If the restriction is longer, the reader may discard the
// start and extend the location. Use the distance between the two points
// we actually send as a lower bound, even for curved work zones.
function canStatePartialSpeed(
  effect: Extract<Effect, { kind: "speed_limit" }>,
  location: Rec | undefined,
  travelOrder: boolean,
  includeLength: boolean,
): boolean {
  const length = effect.partialLength;
  const direction = location?.["direction"] as Rec | undefined;
  if (
    effect.limit.unit !== "km/h" ||
    !Number.isSafeInteger(effect.limit.value) ||
    effect.limit.value <= 0 ||
    effect.limit.value >= 255 ||
    effect.normalization !== "partial" ||
    effect.issues ||
    effect.laneScope ||
    effect.actionStatus ||
    effect.location ||
    effect.validity ||
    effect.applicability.kind !== "all" ||
    effect.compliance !== "mandatory" ||
    effect.advisory ||
    effect.displayed ||
    (!travelOrder && direction?.["value"] !== "both") ||
    location?.["fuzziness"] !== "exact"
  )
    return false;
  if (length === undefined) return travelOrder;
  // CoMaps reads a uint16_t, and ignores it for routing.
  if (
    !includeLength ||
    length.unit !== "m" ||
    !Number.isSafeInteger(length.value) ||
    length.value <= 0 ||
    length.value > 65535
  )
    return false;
  const line = orderedLine(location["geometry"]);
  const start = line?.[0];
  const end = line?.at(-1);
  return !!start && !!end && haversineMeters(start, end) > length.value;
}

/** A root binding cannot place an override or narrow a bidirectional effect. */
function matchedTravelOrder(situation: Rec, matches?: ReadonlyMap<string, number>): boolean {
  const revision = matches?.get(String(situation["id"]));
  if (revision === undefined || revision !== situation["revision"]) return false;
  const location = situation["location"] as Rec;
  const direction = location["direction"] as Rec | undefined;
  if (
    location["geometryOrigin"] !== "source" ||
    location["fuzziness"] !== "exact" ||
    direction?.["value"] !== "positive" ||
    direction["basis"] !== "geometry" ||
    !orderedLine(location["geometry"])
  )
    return false;
  const effects = projectionEffects(situation);
  return (
    effects.filter(({ effect }) => effect.kind === "speed_limit").length === 1 &&
    effects.every(
      ({ effect }) =>
        (effect.kind === "lane_restriction" ||
          (effect.kind === "speed_limit" && effect.normalization === "partial")) &&
        !effect.location &&
        effect.direction?.value === "positive" &&
        effect.direction.basis === "geometry",
    )
  );
}

/** TraFF consumers can route on any event. Apply this before folding reports too. */
export function hasTraffRoutingEvidence(situation: Rec): boolean {
  return (
    (situation["provenance"] as Rec | undefined)?.["origin"] !== "crowd" ||
    (situation["evidence"] as Rec | undefined)?.["routingEligible"] === true
  );
}

function exportDirection(
  diagnostics: ProjectionDiagnostics,
  options?: TraffOptions,
): Directionality | undefined {
  if (!hasTraffRoutingEvidence(diagnostics.situation)) {
    diagnostics.emit(
      "crowd_not_routing_eligible",
      "situation",
      "withheld",
      "/evidence/routingEligible",
      "This crowd report has no explicit routing approval.",
    );
    return undefined;
  }
  const travelOrder = matchedTravelOrder(diagnostics.situation, options?.matchedDirections);
  const blocked = diagnostics.blocked("traff", {
    place: tablePlace,
    travelOrder,
    partialSpeed: (effect) =>
      canStatePartialSpeed(
        effect,
        diagnostics.situation["location"] as Rec,
        travelOrder,
        options?.includePartialSpeedLimits === true,
      ),
  });
  if (blocked) return undefined;
  return travelOrder ? "ONE_DIRECTION" : "BOTH_DIRECTIONS";
}

/**
 * The TraFF events of a situation at `at` told at its own place: its nature,
 * then those of its effects in force or scheduled that hold there. None when
 * TraFF cannot tell the situation truthfully.
 */
export function traffEventsOf(
  registry: Registry,
  situation: Rec,
  at: Date,
  report?: ExportDiagnosticSink,
  options?: TraffOptions,
): TraffEvent[] {
  const diagnostics = new ProjectionDiagnostics(situation, report);
  return exportDirection(diagnostics, options) ? eventsHere(registry, diagnostics, at) : [];
}

function eventsHere(
  registry: Registry,
  diagnostics: ProjectionDiagnostics,
  at: Date,
): TraffEvent[] {
  const { situation } = diagnostics;
  const effects = projectionEffects(situation);
  const out: TraffEvent[] = [];
  const nature = registry.crosswalk.situationTargetCode(
    "traff",
    situation as unknown as SituationClass,
  );
  // A mapped effect owns the restriction, including its filtering and window.
  const represented =
    nature &&
    effects.some(
      ({ effect }) =>
        definesManagementNature(situation, effect) ||
        effectEvent(effect, new ProjectionDiagnostics(situation))?.type === nature,
    );
  if (nature && !represented) out.push(event(nature));
  else if (!nature)
    diagnostics.emit(
      "unsupported_nature",
      "field",
      "omitted",
      "/type",
      "This situation classification has no TraFF nature mapping in the current registry.",
    );
  const here = effects.filter(
    ({ effect, validity }) =>
      !hasOwnPlace(effect) && sameInterval(validity, situation["validity"] as Validity),
  );
  return effectEvents(here, at, out, diagnostics);
}

/** Match sameInterval: absent bounds compare equal, unparseable ones never do. */
function intervalKey({ start, end }: Validity): string | undefined {
  const from = start === undefined ? undefined : Date.parse(start);
  const to = end === undefined ? undefined : Date.parse(end);
  if (Number.isNaN(from) || Number.isNaN(to)) return undefined;
  return `${from}/${to}`;
}

/** Project the main message, then separate intervals and places in first-seen order. */
export function situationTraffMessages(
  registry: Registry,
  situation: Rec,
  at: Date,
  report?: ExportDiagnosticSink,
  options?: TraffOptions,
) {
  const diagnostics = new ProjectionDiagnostics(situation, report);
  const directionality = exportDirection(diagnostics, options);
  if (!directionality) return [];
  const events = eventsHere(registry, diagnostics, at);
  const main =
    events.length > 0
      ? buildMessage(situation, events, diagnostics, directionality, "/location")
      : undefined;
  const out = main === undefined ? [] : [main];
  const validity = situation["validity"] as Validity;
  const groups = new Map<string | ProjectionEffect, ProjectionEffect[]>();
  for (const context of projectionEffects(situation)) {
    const ownPlace = hasOwnPlace(context.effect);
    if (!ownPlace && sameInterval(context.validity, validity)) continue;
    // Each context is unique, so own places and invalid intervals stay singletons.
    const key = ownPlace ? context : (intervalKey(context.validity) ?? context);
    const group = groups.get(key);
    if (group) group.push(context);
    else groups.set(key, [context]);
  }
  for (const group of groups.values()) {
    // Stable against input order; do not bypass collision checks when splitting.
    group.sort((a, b) => a.effect.id.localeCompare(b.effect.id));
    const first = group[0];
    if (first === undefined) continue;
    const ownPlace = hasOwnPlace(first.effect);
    const own = effectEvents(group, at, [], diagnostics);
    if (own.length === 0) continue;
    const message = buildMessage(
      {
        ...situation,

        validity: first.validity,
        location: {
          ...(situation["location"] as Rec),
          ...(ownPlace ? (first.effect.location as Rec) : {}),
        },
      },
      own,
      diagnostics,
      directionality,
      ownPlace ? `${diagnostics.effectPath(first.effect)}/location` : "/location",
      ownPlace ? first.effect : undefined,
      first.effect.id,
    );
    if (message !== undefined) out.push(message);
  }
  return out;
}

/** The first and last seconds an ISO timestamp with a four-digit year can name in UTC. */
const FIRST_WIRE_TIME = Date.parse("0000-01-01T00:00:00Z");
const LAST_WIRE_TIME = Date.parse("9999-12-31T23:59:59Z");

/**
 * The Java TraFF reader accepts second-resolution ISO timestamps only. A
 * source's open-ended `9999-12-31T23:59:59-05:00` falls in the year 10000 in
 * UTC, which has no four-digit year, so it is held at the last second that has.
 */
export const traffTime = (milliseconds: number) =>
  new Date(Math.min(Math.max(milliseconds, FIRST_WIRE_TIME), LAST_WIRE_TIME))
    .toISOString()
    .replace(/\.\d{3}Z$/, "Z");

const wireTime = (value: string) => traffTime(Date.parse(value));

/** Checkpoint for readers that require expiry even when the source has no end. */
export const TRAFF_CHECKPOINT_MS = 3600_000;
/**
 * The checkpoints of a snapshot go on in steps of this. One that moved with every
 * second would make every answer another, and a reader has to take the whole
 * feed again for it.
 */
const SNAPSHOT_STEP_MS = 900_000;

function buildMessage(
  situation: Rec,
  events: TraffEvent[],
  diagnostics: ProjectionDiagnostics,
  directionality: Directionality,
  path: string,
  effect?: Effect,
  splitId?: string,
) {
  const location = buildLocation(situation, diagnostics, directionality, path, effect);
  if (location === undefined) return undefined;
  const validity = situation["validity"] as Validity;
  const provenance = situation["provenance"] as Rec;
  const freshness = situation["freshness"] as Rec;
  const updated =
    (provenance["sourceUpdatedAt"] as string | undefined) ?? (freshness["fetchedAt"] as string);
  const expiration = (freshness["expiresAt"] as string | undefined) ?? validity.end;
  return {
    bounds: location.bounds,
    roadClass: location.roadClass,
    xml: {
      "@_id":
        xmlIdPart(String(situation["id"])) +
        (splitId === undefined ? "" : `#${xmlIdPart(splitId)}`),
      "@_receive_time": wireTime(freshness["fetchedAt"] as string),
      "@_update_time": wireTime(updated),
      "@_urgency": urgencyOf(situation["severity"]),
      ...(expiration ? { "@_expiration_time": wireTime(expiration) } : {}),
      ...(validity.start ? { "@_start_time": wireTime(validity.start) } : {}),
      ...(validity.end ? { "@_end_time": wireTime(validity.end) } : {}),
      ...(situation["temporality"] === "forecast" ? { "@_forecast": "true" } : {}),
      events: {
        event: events.map((e) => ({
          "@_class": e.cls,
          "@_type": e.type,
          ...Object.fromEntries(
            Object.entries(e.quantifiers ?? {}).map(([key, value]) => [`@_${key}`, value]),
          ),
          ...(e.diversion
            ? {
                supplementary_info: {
                  "@_class": "DIVERSION",
                  "@_type": "S_DIVERSION_FOLLOW_DIVERSION_SIGNS",
                },
              }
            : {}),
        })),
      },
      location: location.xml,
    },
  };
}

/**
 * Projects situations to a TraFF v0.8 `<feed>` document, evaluated at `at`.
 * A situation with no event TraFF can carry, or with a vehicle-specific
 * effect, is left out. Locations whose explicit direction cannot be represented
 * without guessing travel order are withheld too. An open-ended message expires
 * an hour to an hour and a quarter after `at`. TraFF carries no feed-level attribution element;
 * credit travels via HTTP headers and each source's licence.
 */
export function situationsToTraff(
  registry: Registry,
  situations: readonly Rec[],
  at: Date = new Date(),
  report?: ExportDiagnosticSink,
  options?: TraffOptions,
): string {
  const checkpoint = traffTime(
    Math.ceil(at.getTime() / SNAPSHOT_STEP_MS) * SNAPSHOT_STEP_MS + TRAFF_CHECKPOINT_MS,
  );
  const messages = situations.flatMap((situation) =>
    situationTraffMessages(registry, situation, at, report, options).map(({ xml }) => {
      xml["@_expiration_time"] ??= checkpoint;
      return xml;
    }),
  );
  return traffFeedDocument(messages);
}

/** A standalone feed uses the same message representation as subscription responses. */
export function traffFeedDocument(messages: readonly Rec[]): string {
  return buildXmlDocument({ feed: { message: messages } });
}

type TraffStatus =
  | "OK"
  | "INVALID"
  | "SUBSCRIPTION_REJECTED"
  | "SUBSCRIPTION_UNKNOWN"
  | "PUSH_REJECTED"
  | "INTERNAL_ERROR";

/** An absent feed and an empty differential feed have different meanings. */
export function traffResponse(
  status: TraffStatus,
  options: {
    id?: string;
    timeout?: number;
    capabilities?: boolean;
    messages?: readonly Rec[];
  } = {},
): string {
  const { id, timeout, capabilities, messages } = options;
  return buildXmlDocument({
    response: {
      "@_status": status,
      ...(id ? { "@_subscription_id": id } : {}),
      ...(timeout ? { "@_timeout": timeout } : {}),
      ...(capabilities ? { capabilities: { "@_min_version": 8, "@_target_version": 8 } } : {}),
      ...(messages ? { feed: { message: messages } } : {}),
    },
  });
}
