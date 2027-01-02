import type { Confidence, GeoJsonGeometry } from "@openconditions/core";
import { coreLog, deriveSeverity } from "@openconditions/core";
import {
  listAt,
  type RecordSkipReason,
  readAnswer,
  recordSkipped,
  statedId,
} from "@openconditions/ingest-framework/importer";
import {
  toRestrictionInstant,
  WZDX,
  WZDX_LANE_STATUSES,
  WZDX_LANE_TYPES,
  WZDX_WORKER_PRESENCE_DEFINITIONS,
  WZDX_WORKER_PRESENCE_METHODS,
  wzdxClassification,
} from "@openconditions/model-roads";
import { msOf } from "./dedupe.js";
import { endEntry, skipEvent } from "./event-skips.js";
import { feedOrigin } from "./feed-origin.js";
import {
  LANE_STATUSES,
  type LaneStatus,
  type Restriction,
  type RoadEvent,
  type RoadRef,
  type SituationHints,
} from "./model.js";
import { coarseOf, coarseType } from "./situation/classes.js";
import { entryOf, usableGeometry } from "./situation/location.js";
import type { SourceDescriptor } from "./types.js";

interface WzdxLane {
  order?: number;
  status?: string;
  type?: string;
  restrictions?: WzdxRestriction[];
}

interface WzdxTypeOfWork {
  type_name?: string;
  is_architectural_change?: boolean;
}

interface WzdxWorkerPresence {
  are_workers_present?: boolean;
  confidence?: string;
  method?: string;
  definition?: string[];
  worker_presence_last_confirmed_date?: string;
}

interface WzdxRelatedEvent {
  id?: string;
  type?: string;
}

/** The 4.0 `Relationship` (3.1's too), deprecated in 4.1 for `related_road_events`. */
interface WzdxRelationship {
  first?: unknown;
  next?: unknown;
  parents?: unknown;
  children?: unknown;
}

interface WzdxCoreDetails {
  data_source_id?: string;
  event_type?: string;
  road_names?: string[];
  direction?: string;
  description?: string;
  name?: string;
  creation_date?: string;
  update_date?: string;
  id?: string;
  related_road_events?: WzdxRelatedEvent[];
  relationship?: WzdxRelationship;
}

interface WzdxRestriction {
  type?: string;
  value?: number;
  unit?: string;
}

interface WzdxProperties {
  core_details?: WzdxCoreDetails;
  vehicle_impact?: string;
  start_date?: string;
  end_date?: string;
  is_start_date_verified?: boolean;
  start_date_accuracy?: string;
  is_end_date_verified?: boolean;
  end_date_accuracy?: string;
  is_start_position_verified?: boolean;
  is_end_position_verified?: boolean;
  beginning_accuracy?: string;
  ending_accuracy?: string;
  location_method?: string;
  lanes?: WzdxLane[];
  beginning_milepost?: number;
  ending_milepost?: number;
  beginning_cross_street?: string;
  ending_cross_street?: string;
  reduced_speed_limit_kph?: number;
  /** 3.1: the reduced speed limit, in a unit the schema does not state. */
  reduced_speed_limit?: number;
  restrictions?: WzdxRestriction[];
  types_of_work?: WzdxTypeOfWork[];
  worker_presence?: WzdxWorkerPresence;
  work_zone_type?: string;
  event_status?: string;
  [key: string]: unknown;
}

interface WzdxFeature {
  id?: string;
  type?: string;
  properties?: WzdxProperties;
  geometry?: GeoJsonGeometry | null;
}

interface WzdxFeedInfo {
  version?: unknown;
  data_sources?: unknown;
}

interface WzdxFeed {
  type?: string;
  feed_info?: WzdxFeedInfo;
  road_event_feed_info?: WzdxFeedInfo;
  features?: WzdxFeature[];
  [key: string]: unknown;
}

/**
 * Counts the enumerated values the parser met but does not map. The record
 * carrying one is still published, without that value.
 */
interface Unread {
  count: number;
}

const valueSet = (values: readonly string[]) => new Set<string>(values);
const EVENT_TYPES = valueSet(WZDX.eventType);
const VEHICLE_IMPACTS = valueSet(WZDX.vehicleImpact);
const WORK_TYPES = valueSet(WZDX.workTypeName);
const RESTRICTION_TYPES = valueSet(WZDX.restrictionType);
const UNITS = valueSet(WZDX.unitOfMeasurement);
const TIME_VERIFICATIONS = valueSet(WZDX.timeVerification);
const EVENT_STATUSES = valueSet(WZDX.eventStatus);
const WORK_ZONE_TYPES = valueSet(WZDX.workZoneType);
const RELATED_TYPES = valueSet(WZDX.relatedRoadEventType);
const LOCATION_METHODS = valueSet(WZDX.locationMethod);
const SPATIAL_VERIFICATIONS = valueSet(WZDX.spatialVerification);
const PRESENCE_CONFIDENCES = valueSet(WZDX.workerPresenceConfidence);
const PRESENCE_METHODS = valueSet(WZDX.workerPresenceMethod);
const PRESENCE_DEFINITIONS = valueSet(WZDX.workerPresenceDefinition);

/** A string value of an enumeration the parser reads; any other string counts as unread. */
function known(values: ReadonlySet<string>, raw: unknown, unread: Unread): string | undefined {
  if (typeof raw !== "string") return undefined;
  if (values.has(raw)) return raw;
  unread.count++;
  return undefined;
}

const isLaneStatus = (s: string | undefined): s is LaneStatus["status"] =>
  (LANE_STATUSES as readonly (string | undefined)[]).includes(s);

/** A WZDx 4.x `LaneStatus` value as a model lane status, through the WZDx crosswalk. */
function laneStatusOf(raw: string | undefined): LaneStatus["status"] | undefined {
  const status = entryOf(WZDX_LANE_STATUSES, raw?.toLowerCase());
  return isLaneStatus(status) ? status : undefined;
}

/**
 * The lane status a WZDx 3.1 `LaneType` carried, which 3.1 deprecated in
 * favour of the lane's own `status`: the right merging lane tapers into the
 * lane to its left (`merge-left`) and the left one into the lane to its right;
 * an alternating-flow and a reversible lane are `alternating-flow`.
 */
const LEGACY_LANE_STATUSES: Readonly<Record<string, string>> = {
  "right-merging-lane": "merge-left",
  "left-merging-lane": "merge-right",
  "alternating-flow-lane": "alternating-flow",
  "reversible-lane": "alternating-flow",
};

/**
 * A lane's type, 4.x or 3.1 (the crosswalk reads both), and its status. A 3.1
 * type that carried a status supplies it where the lane's own `status` leaves
 * the lane `open`.
 */
function laneTypeAndStatus(
  lane: WzdxLane,
  unread: Unread,
): { type?: string; status: string | undefined } {
  const raw = typeof lane.type === "string" ? lane.type : undefined;
  const status = typeof lane.status === "string" ? lane.status : undefined;
  if (raw === undefined) return { status };
  if (!Object.hasOwn(WZDX_LANE_TYPES, raw)) {
    unread.count++;
    return { status };
  }
  const legacy = LEGACY_LANE_STATUSES[raw];
  return {
    type: raw,
    status: legacy !== undefined && status?.toLowerCase() === "open" ? legacy : status,
  };
}

/**
 * Kernel lane types that are no lane for traffic: WZDx defines a shoulder as
 * "not intended for general traffic" and a parking lane as "not allowed for
 * travel", and a sidewalk, bike lane or median carries no motor vehicles.
 * `vehicle_impact` is "the impact to vehicular lanes", so closing one of
 * these closes none of the road's lanes: a closed shoulder beside open
 * travel lanes is still `all-lanes-open`.
 */
const NON_TRAVEL_LANES: ReadonlySet<string> = new Set([
  "shoulder",
  "sidewalk",
  "bicycle",
  "parking",
  "median",
]);

const isTravelLane = (type: string | undefined) => {
  const kernel = entryOf(WZDX_LANE_TYPES, type);
  return kernel == null || !NON_TRAVEL_LANES.has(kernel);
};

/**
 * A road event's lanes, with how many of its travel lanes there are and how
 * many of them are closed. Every listed lane is kept with its type and
 * status; only a travel lane counts (`NON_TRAVEL_LANES`).
 */
function parseLanes(
  rawLanes: WzdxLane[] | undefined,
  unread: Unread,
): {
  laneStatuses: LaneStatus[];
  closed: number;
  total: number;
} {
  if (!Array.isArray(rawLanes) || rawLanes.length === 0) {
    return { laneStatuses: [], closed: 0, total: 0 };
  }

  let closed = 0;
  let total = 0;
  let position = 0;
  const laneStatuses: LaneStatus[] = [];

  for (const lane of rawLanes) {
    position++;
    if (!lane || typeof lane !== "object") {
      total++;
      continue;
    }
    const { type, status: rawStatus } = laneTypeAndStatus(lane, unread);
    const travel = isTravelLane(type);
    if (travel) total++;
    const status = laneStatusOf(rawStatus);
    // A lane whose status is outside the spec still counts towards the total,
    // but nothing is said about it rather than guessing it open.
    if (status === undefined) {
      if (rawStatus !== undefined) unread.count++;
      continue;
    }
    // A merging lane tapers into its neighbour and ends, so like a closed lane
    // it carries no traffic through the work zone.
    if (travel && (status === "closed" || status === "merge_left" || status === "merge_right")) {
      closed++;
    }

    const laneRestrictions = parseRestrictions(lane.restrictions, unread);
    laneStatuses.push({
      // An order that is no whole number a lane could have is the lane's place in the list.
      index:
        typeof lane.order === "number" && Number.isSafeInteger(lane.order) && lane.order >= 1
          ? lane.order
          : position,
      status,
      ...(type !== undefined ? { type } : {}),
      ...(laneRestrictions ? { restrictions: laneRestrictions } : {}),
    });
  }

  return { laneStatuses, closed, total };
}

/**
 * A work zone's `WorkZoneType`: `planned-moving-area`, the planned extent of a
 * moving operation somewhere within it, is the model's `area`.
 */
function workZoneTypeOf(raw: unknown, unread: Unread): RoadEvent["workZoneType"] | undefined {
  const type = known(WORK_ZONE_TYPES, raw, unread);
  if (type === "planned-moving-area") return "area";
  return type === "static" || type === "moving" ? type : undefined;
}

/**
 * The lifecycle a deprecated `event_status` declares. `planned` (estimated
 * during planning) and `pending` (scheduled for the near future) both say the
 * work zone is not yet in place, the model's `planned`; `completed` ends it.
 * Without one, its dates decide.
 */
function lifecycleOf(
  raw: unknown,
  unread: Unread,
): { status: RoadEvent["status"]; validityStatus?: SituationHints["validityStatus"] } {
  switch (known(EVENT_STATUSES, raw, unread)) {
    case "planned":
    case "pending":
      return { status: "active", validityStatus: "planned" };
    case "completed":
      return { status: "archived" };
    case "cancelled":
      return { status: "cancelled" };
    default:
      return { status: "active" };
  }
}

function vehicleImpactToRoadState(vehicleImpact: string | undefined) {
  switch (vehicleImpact) {
    case "all-lanes-closed":
      return "closed";
    case "some-lanes-closed":
    case "some-lanes-closed-merge-left":
    case "some-lanes-closed-merge-right":
    case "some-lanes-closed-split":
      return "some_lanes_closed";
    case "alternating-one-way":
      return "single_lane_alternating";
    case "all-lanes-open":
    case "all-lanes-open-shift-left":
    case "all-lanes-open-shift-right":
      return "open";
    // `flagging` and `temporary-traffic-signal` name the traffic control, not
    // which lanes stay open; they and `unknown` leave the road state to the
    // lane data.
    default:
      return undefined;
  }
}

function parseRoads(coreDetails: WzdxCoreDetails, props: WzdxProperties): RoadRef[] {
  const names = Array.isArray(coreDetails.road_names)
    ? coreDetails.road_names.filter((name): name is string => typeof name === "string")
    : [];

  return names.map((name) => {
    const ref: RoadRef = { name };
    if (typeof coreDetails.direction === "string") ref.direction = coreDetails.direction;
    if (typeof props.beginning_cross_street === "string") ref.from = props.beginning_cross_street;
    if (typeof props.ending_cross_street === "string") ref.to = props.ending_cross_street;
    if (typeof props.beginning_milepost === "number") ref.milepostFrom = props.beginning_milepost;
    if (typeof props.ending_milepost === "number") ref.milepostTo = props.ending_milepost;
    return ref;
  });
}

/**
 * A road or lane's `Restriction` list. A type or unit outside the standard is
 * kept as the source gave it, so the restriction still shows as evidence, and
 * counted as unread. A blank type or unit shows nothing and is only counted.
 */
function parseRestrictions(
  raw: WzdxRestriction[] | undefined,
  unread: Unread,
): Restriction[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: Restriction[] = [];
  for (const r of raw) {
    if (r && typeof r.type === "string") {
      known(RESTRICTION_TYPES, r.type, unread);
      if (r.type.trim() === "") continue;
      const item: Restriction = { type: r.type };
      if (typeof r.value === "number") item.value = r.value;
      if (typeof r.unit === "string") {
        known(UNITS, r.unit, unread);
        if (r.unit.trim() !== "") item.unit = r.unit;
      }
      out.push(item);
    }
  }
  return out.length > 0 ? out : undefined;
}

const idList = (raw: unknown): string[] =>
  Array.isArray(raw) ? raw.filter((id): id is string => typeof id === "string" && id !== "") : [];

/**
 * The road events of the feed, by the ids the feed names them by, with the
 * `event_type` of each by the parser's id.
 */
interface FeedIndex {
  ids: ReadonlyMap<string, string>;
  eventTypes: ReadonlyMap<string, unknown>;
}

/**
 * The road events of the feed that the deprecated `relationship`'s `parents`
 * or `children` name. Either "can but do not have to correspond to a WZDx
 * entity": a parent may be a project or phase, a child a piece of equipment.
 * Only an id of a road event of the same feed is read, as 4.1's
 * `related_road_events`, which replaced them: a detour among a work zone's
 * children is its `related-detour`, and a work zone among a detour's parents
 * the `related-work-zone`, as the 4.1 examples restate the 4.0 ones. Any
 * other road event they name is related without a type.
 */
function hierarchyOf(
  raw: unknown,
  ownType: unknown,
  index: FeedIndex,
  role: "parent" | "child",
): WzdxRelatedEvent[] {
  const out: WzdxRelatedEvent[] = [];
  for (const id of idList(raw)) {
    const parserId = index.ids.get(id);
    if (parserId === undefined) continue;
    const type = index.eventTypes.get(parserId);
    const detour = role === "child" ? type : ownType;
    const other = role === "child" ? ownType : type;
    const typed = detour === "detour" && other !== "detour";
    out.push({
      id,
      ...(typed ? { type: role === "child" ? "related-detour" : "related-work-zone" } : {}),
    });
  }
  return out;
}

/**
 * The road events this one names: its `related_road_events`, and the
 * relationships the deprecated `relationship` gives: its `first` and `next`,
 * which 4.1 replaced with `first-in-sequence` and `next-in-sequence`, and the
 * road events its `parents` and `children` name ({@link hierarchyOf}). A
 * road event is not related to itself: 4.0's first road event of a sequence
 * names itself as `first`, which 4.1's examples drop.
 */
function relatedOf(
  coreDetails: WzdxCoreDetails,
  ownId: string,
  idOf: (raw: string) => string,
  index: FeedIndex,
): { id: string; type?: string }[] {
  const listed = Array.isArray(coreDetails.related_road_events)
    ? coreDetails.related_road_events.filter(
        (r): r is WzdxRelatedEvent => !!r && typeof r.id === "string",
      )
    : [];
  const relationship = coreDetails.relationship;
  const all =
    !relationship || typeof relationship !== "object"
      ? listed
      : [
          ...listed,
          ...idList(relationship.first).map((id) => ({ id, type: "first-in-sequence" })),
          ...idList(relationship.next).map((id) => ({ id, type: "next-in-sequence" })),
          ...hierarchyOf(relationship.parents, coreDetails.event_type, index, "parent"),
          ...hierarchyOf(relationship.children, coreDetails.event_type, index, "child"),
        ];
  return all.map((r) => ({ ...r, id: idOf(r.id as string) })).filter((r) => r.id !== ownId);
}

function relatedIdsOf(related: readonly { id: string }[]): string[] | undefined {
  const ids = [...new Set(related.map((r) => r.id))];
  return ids.length > 0 ? ids : undefined;
}

function relatedEventsOf(
  related: readonly { id: string; type?: string }[],
  unread: Unread,
): { id: string; type?: string }[] | undefined {
  const events = related.map((r) => {
    const type = known(RELATED_TYPES, r.type, unread);
    return { id: r.id, ...(type !== undefined ? { type } : {}) };
  });
  return events.length > 0 ? events : undefined;
}

/**
 * A boolean flag of the standard. Any other value, such as the strings
 * `"true"` and `"false"` tag v4.1's own examples give, is not guessed at but
 * counted as unread.
 */
function flagOf(raw: unknown, unread: Unread): boolean | undefined {
  if (typeof raw === "boolean") return raw;
  if (raw !== undefined && raw !== null) unread.count++;
  return undefined;
}

/**
 * Whether a date or position was verified: the boolean 4.1 introduced, else
 * the deprecated `TimeVerification` or `SpatialVerification` it replaced.
 */
function verifiedOf(
  flag: unknown,
  accuracy: unknown,
  values: ReadonlySet<string>,
  unread: Unread,
): boolean | undefined {
  const stated = known(values, accuracy, unread);
  const read = flagOf(flag, unread);
  if (read !== undefined) return read;
  return stated === undefined ? undefined : stated === "verified";
}

/**
 * The event's certainty from whether its start was verified: a verified start
 * (`is_start_date_verified`, or the deprecated `start_date_accuracy` of
 * `verified`) was observed in the field, an `estimated` one is likely.
 * `worker_presence.confidence` qualifies only `are_workers_present`, never the
 * work zone itself, so it is not read as the event's certainty.
 */
function confidenceFrom(props: WzdxProperties): Confidence | undefined {
  const accuracy = props.start_date_accuracy;
  if (props.is_start_date_verified === true || accuracy === "verified") return "observed";
  if (accuracy === "estimated") return "likely";
  return undefined;
}

/**
 * A work zone's `WorkerPresence` beyond `are_workers_present`: how presence
 * is found, what counts as present, when it was last confirmed and the
 * publisher's confidence in it.
 */
function workerPresenceOf(
  raw: WzdxWorkerPresence | undefined,
  unread: Unread,
): RoadEvent["workerPresence"] {
  if (!raw || typeof raw !== "object") return undefined;
  const confidence = known(PRESENCE_CONFIDENCES, raw.confidence, unread) as
    | "low"
    | "medium"
    | "high"
    | undefined;
  const method = known(PRESENCE_METHODS, raw.method, unread);
  const mappedMethod = method !== undefined ? WZDX_WORKER_PRESENCE_METHODS[method] : undefined;
  const definition = (Array.isArray(raw.definition) ? raw.definition : [])
    .map((d) => known(PRESENCE_DEFINITIONS, d, unread))
    .flatMap((d) => {
      const mapped = d !== undefined ? WZDX_WORKER_PRESENCE_DEFINITIONS[d] : undefined;
      return mapped !== undefined ? [mapped] : [];
    });
  const confirmedAt = toRestrictionInstant(raw.worker_presence_last_confirmed_date) ?? undefined;
  const out = {
    ...(mappedMethod !== undefined ? { method: mappedMethod } : {}),
    ...(definition.length > 0 ? { definition: [...new Set(definition)] } : {}),
    ...(confirmedAt !== undefined ? { confirmedAt } : {}),
    ...(confidence !== undefined ? { confidence } : {}),
  };
  return Object.keys(out).length > 0 ? out : undefined;
}

/** The types of work a work zone names that WZDx defines, each with whether it changes the road's layout. */
function typesOfWorkOf(raw: WzdxTypeOfWork[] | undefined): RoadEvent["typesOfWork"] {
  const out = (Array.isArray(raw) ? raw : [])
    .filter((w) => !!w && typeof w.type_name === "string" && WORK_TYPES.has(w.type_name))
    .map((w) => ({
      name: (w.type_name as string).replaceAll("-", "_"),
      ...(typeof w.is_architectural_change === "boolean"
        ? { architecturalChange: w.is_architectural_change }
        : {}),
    }));
  return out.length > 0 ? out : undefined;
}

/**
 * The `location_method` of a road event's data source. WZDx 3.1 states it
 * per `RoadEventDataSource`; 4.0 moved it onto each work zone. A feed with a
 * single data source has it for every event, even where the source leaves out
 * its `data_source_id`.
 */
function locationMethodsOf(feed: WzdxFeed): (dataSourceId: unknown) => unknown {
  const raw = (feed.feed_info ?? feed.road_event_feed_info)?.data_sources;
  const sources = (Array.isArray(raw) ? raw : []) as ({
    data_source_id?: unknown;
    location_method?: unknown;
  } | null)[];
  const byId = new Map(sources.map((s) => [s?.data_source_id, s?.location_method]));
  return (dataSourceId) =>
    byId.get(dataSourceId) ?? (sources.length === 1 ? sources[0]?.location_method : undefined);
}

const KPH_PER_MPH = 1.609344;

/**
 * The reduced speed limit in km/h: 4.x's `reduced_speed_limit_kph`, else
 * 3.1's `reduced_speed_limit` in the unit the catalogue states the
 * publisher writes it in. A 3.1 limit from a feed whose unit the catalogue
 * does not state is counted as unread.
 */
function speedLimitOf(
  props: WzdxProperties,
  unit: SourceDescriptor["speedUnit"],
  unread: Unread,
): number | undefined {
  if (typeof props.reduced_speed_limit_kph === "number") return props.reduced_speed_limit_kph;
  const limit = props.reduced_speed_limit;
  if (typeof limit !== "number") return undefined;
  if (unit === "km/h") return limit;
  if (unit === "mph") return Math.round(limit * KPH_PER_MPH * 100) / 100;
  unread.count++;
  return undefined;
}

/** The v3 property names that v4 moved into the `core_details` sub-object. */
const V3_CORE_KEYS = [
  "data_source_id",
  "event_type",
  "road_names",
  "direction",
  "description",
  "name",
  "creation_date",
  "update_date",
  "id",
  "related_road_events",
  "relationship",
] as const;

/** A 3.1 `LaneRestriction` (`restriction_type`, `restriction_value`, `restriction_units`) as a 4.x `Restriction`. */
function liftLaneRestriction(r: unknown): unknown {
  if (!r || typeof r !== "object") return r;
  const v3 = r as Record<string, unknown>;
  if (v3["type"] !== undefined || v3["restriction_type"] === undefined) return r;
  return {
    type: v3["restriction_type"],
    ...(v3["restriction_value"] !== undefined ? { value: v3["restriction_value"] } : {}),
    ...(v3["restriction_units"] !== undefined ? { unit: v3["restriction_units"] } : {}),
  };
}

/**
 * Normalise a WZDx 3.1 feature's properties into the v4 shape.
 *
 * v3 puts the core fields directly on `properties`; v4 groups them under
 * `core_details`. Feeding a v3 body to the v4 mapping unchanged silently yields
 * events with no event type at all — Québec City's 493 work zones all landed as
 * `other` — so the lift happens before the mapping rather than by relaxing the
 * version gate. The other 3.1 shapes 4.0 replaced are lifted too:
 *
 * - `restrictions` is a list of `RoadRestriction` flags, not of objects;
 * - a lane restriction is a `LaneRestriction` (`restriction_type`, ...);
 * - `workers_present` is a bare flag, not a `worker_presence` object;
 * - the deprecated `road_name` and `road_number` stand in for `road_names`;
 * - lanes may still carry the `alternating-one-way` status 3.1 deprecated in
 *   favour of `alternating-flow`, which v4 removed.
 *
 * 3.1's `reduced_speed_limit` states no unit (4.0 replaced it with
 * `reduced_speed_limit_kph`; the 3.1 schema says only "the reduced speed
 * limit posted"), so it is read in the unit the catalogue gives the feed
 * (`speedLimitOf`). A lane's `lane_number` restates the position its
 * `order` gives. A body that
 * already has `core_details` is returned untouched.
 */
function liftV3Properties(props: WzdxProperties): WzdxProperties {
  if (props.core_details) return props;
  const hasV3Core = V3_CORE_KEYS.some((k) => props[k] !== undefined);
  if (!hasV3Core) return props;

  const core: WzdxCoreDetails = {};
  for (const key of V3_CORE_KEYS) {
    if (props[key] !== undefined) (core as Record<string, unknown>)[key] = props[key];
  }
  if (!Array.isArray(core.road_names) || core.road_names.length === 0) {
    const legacy = [props["road_number"], props["road_name"]].filter(
      (n): n is string => typeof n === "string" && n.length > 0,
    );
    if (legacy.length > 0) core.road_names = [...new Set(legacy)];
  }
  const lanes = Array.isArray(props.lanes)
    ? props.lanes.map((lane) => {
        if (!lane || typeof lane !== "object") return lane;
        const status =
          typeof lane.status === "string" && lane.status.toLowerCase() === "alternating-one-way"
            ? "alternating-flow"
            : lane.status;
        return {
          ...lane,
          ...(status !== undefined ? { status } : {}),
          ...(Array.isArray(lane.restrictions)
            ? { restrictions: lane.restrictions.map(liftLaneRestriction) as WzdxRestriction[] }
            : {}),
        };
      })
    : props.lanes;
  const restrictions = Array.isArray(props.restrictions)
    ? (props.restrictions as unknown[]).map((r) => (typeof r === "string" ? { type: r } : r))
    : props.restrictions;
  const workersPresent = props["workers_present"];
  return {
    ...props,
    core_details: core,
    ...(lanes !== undefined ? { lanes } : {}),
    ...(restrictions !== undefined ? { restrictions: restrictions as WzdxRestriction[] } : {}),
    ...(props.worker_presence === undefined && typeof workersPresent === "boolean"
      ? { worker_presence: { are_workers_present: workersPresent } }
      : {}),
  };
}

/**
 * A road event's id within its data source: an `id` a publisher puts beside
 * its core details (no WZDx version defines one there), else the feature's
 * `id`, else 3.1's deprecated `road_event_id`.
 */
function rawIdOf(feature: WzdxFeature, props: WzdxProperties): string | undefined {
  // A blank id names nothing, so the next one is read.
  const named = (id: unknown) =>
    (typeof id === "string" && id.trim() !== "") || typeof id === "number" ? String(id) : undefined;
  return named(props.core_details?.id) ?? named(feature.id) ?? named(props["road_event_id"]);
}

/**
 * The id a road event that cannot be read is listed under, if it gives one. Its data source is
 * part of that, so in a feed that states them (`ofDataSource`) the event has to as well.
 */
function idOfUnread(
  feature: WzdxFeature | null | undefined,
  ofDataSource: boolean,
): string | undefined {
  if (!feature || typeof feature !== "object") return undefined;
  const { properties } = feature;
  const props = properties && typeof properties === "object" ? liftV3Properties(properties) : {};
  const id = statedId(props.core_details?.id, feature.id, props["road_event_id"]);
  const source = props.core_details?.data_source_id;
  if (id === undefined || (source == null ? ofDataSource : statedId(source) === undefined))
    return undefined;
  return qualified(source, id);
}

/** Whether a feed states data sources: one that it lists itself, or that of any road event. */
function statesDataSources(feed: WzdxFeed & { features: readonly WzdxFeature[] }): boolean {
  const listed = (feed.feed_info ?? feed.road_event_feed_info)?.data_sources;
  return (
    (Array.isArray(listed) && listed.some((source) => source?.data_source_id != null)) ||
    feed.features.some((feature) => {
      const properties = feature?.properties;
      return (
        !!properties &&
        typeof properties === "object" &&
        liftV3Properties(properties).core_details?.data_source_id != null
      );
    })
  );
}

/** A road event's id, qualified by its data source as the parser names events. */
function qualified(dataSourceId: unknown, rawId: string): string {
  return typeof dataSourceId === "string" || typeof dataSourceId === "number"
    ? `${dataSourceId}:${rawId}`
    : rawId;
}

/**
 * The parser's id of each road event of a feed, by the ids the feed names it
 * by, and each one's `event_type`. A related road event is named by its
 * feature `id`, which "should correspond to the id of a RoadEventFeature
 * within the same WZDx feed"; 3.0's `relationship` named it by its
 * `road_event_id`.
 */
function feedIndexOf(features: readonly WzdxFeature[]): FeedIndex {
  const ids = new Map<string, string>();
  const eventTypes = new Map<string, unknown>();
  for (const feature of features) {
    if (!feature?.properties || typeof feature.properties !== "object") continue;
    const props = liftV3Properties(feature.properties);
    const rawId = rawIdOf(feature, props);
    if (rawId === undefined) continue;
    const id = qualified(props.core_details?.data_source_id, rawId);
    const names = [feature.id, rawId, props["road_event_id"]]
      .filter((n) => typeof n === "string" || typeof n === "number")
      .map(String);
    for (const name of names) if (!ids.has(name)) ids.set(name, id);
    if (!eventTypes.has(id)) eventTypes.set(id, props.core_details?.event_type);
  }
  return { ids, eventTypes };
}

/**
 * One event per road event id, the one updated last. A WZDx feed publishes
 * each direction of travel (its first business rule) and each occurrence of a
 * recurring work zone as a road event of its own, often over the same stretch
 * of road with the same description, so events are never folded by place or
 * text: only a road event published twice under its id is one.
 */
function latestById(events: RoadEvent[]): RoadEvent[] {
  const byId = new Map<string, RoadEvent>();
  for (const event of events) {
    const seen = byId.get(event.id);
    if (!seen || msOf(event.dataUpdatedAt) > msOf(seen.dataUpdatedAt)) {
      byId.set(event.id, event);
    }
  }
  return [...byId.values()];
}

/**
 * The version a feed declares, when the parser does not read it. WZDx 3.x and
 * 4.x are read (3.x through {@link liftV3Properties}): 3.1 only added to 3.0
 * (the bounding box, `road_names`, the feature `id`, the `license`, and lane
 * and restriction values) and deprecated what 3.0 required in their favour,
 * so a 3.0 road event is one the lift reads. So is CWZ 1.x, the standard WZDx
 * became, which publishes the 4.2 WorkZoneFeed shape under `feed_info`.
 * WZDx 1.x and 2.0 also declared their version, under `road_event_feed_info`,
 * in shapes the lift does not cover. A feed that declares no version is read
 * by its shape.
 */
function unreadVersion(feed: WzdxFeed): string | undefined {
  const raw = (feed.feed_info ?? feed.road_event_feed_info)?.version;
  if (typeof raw !== "string" && typeof raw !== "number") return undefined;
  const version = String(raw).trim();
  if (/^4(\.\d+)*$/.test(version) || /^3\.[01](\.\d+)*$/.test(version)) return undefined;
  if (feed.feed_info !== undefined && /^1(\.\d+)*$/.test(version)) return undefined;
  return version;
}

/**
 * Parse a WZDx v3.x or v4.x WorkZoneFeed or v4.0 RoadRestrictionFeed (GeoJSON
 * FeatureCollection) and return an array of RoadEvent observations. Severity
 * is always derived from vehicle_impact and lane data.
 *
 * Throws on a feed without features, or with features in a version the parser
 * does not read. What is left out is counted per source: a feature with no valid geometry
 * (`no_geometry`), one without the required `event_type` or that cannot be
 * read (`malformed`), and one whose `event_type` is not a WZDx road event type
 * (`unknown_type`). An enumerated value outside the standard is left out of
 * the event that carries it and counted as `unknown_value`.
 */
export function parseWzdx(geojson: string | Buffer, src: SourceDescriptor): RoadEvent[] {
  const feed = readAnswer(geojson, "the WZDx feed", (doc) => {
    listAt(doc, "the WZDx feed", "features");
    return doc as WzdxFeed & { features: NonNullable<WzdxFeed["features"]> };
  });
  const { features } = feed;
  if (features.length === 0) return [];
  const version = unreadVersion(feed);
  if (version !== undefined) throw new Error(`WZDx version ${version} is not read`);

  const out: RoadEvent[] = [];
  const unread: Unread = { count: 0 };
  let localCounter = 0;
  const index = feedIndexOf(features);
  const ofDataSource = statesDataSources(feed);
  const sourceLocationMethod = locationMethodsOf(feed);

  for (const feature of features) {
    const skip = (reason: RecordSkipReason) => {
      const id = idOfUnread(feature, ofDataSource);
      const { status } = lifecycleOf(feature?.properties?.event_status, { count: 0 });
      if (id !== undefined && status !== "active") endEntry(src.id, reason, id);
      else skipEvent(src.id, reason, id);
    };
    try {
      if (!feature || typeof feature !== "object") {
        skip("malformed");
        continue;
      }
      const geometry = usableGeometry(feature.geometry);
      if (geometry === undefined) {
        skip("no_geometry");
        continue;
      }
      if (!feature.properties || typeof feature.properties !== "object") {
        skip("malformed");
        continue;
      }

      const props = liftV3Properties(feature.properties);
      const coreDetails = props.core_details ?? {};
      const eventType = coreDetails.event_type;
      if (typeof eventType !== "string" || eventType === "") {
        skip("malformed");
        continue;
      }
      if (!EVENT_TYPES.has(eventType)) {
        skip("unknown_type");
        continue;
      }

      const typesOfWork = (Array.isArray(props.types_of_work) ? props.types_of_work : [])
        .map((w) => w?.type_name)
        .filter((n): n is string => typeof n === "string");
      for (const name of typesOfWork) known(WORK_TYPES, name, unread);
      // A restriction road event's nature is its restrictions, on the road or,
      // where it gives them only there, on its lanes.
      const classification = wzdxClassification(
        eventType,
        typesOfWork,
        [
          ...(Array.isArray(props.restrictions) ? props.restrictions : []),
          ...(Array.isArray(props.lanes) ? props.lanes : []).flatMap((l) =>
            Array.isArray(l?.restrictions) ? l.restrictions : [],
          ),
        ]
          .map((r) => (r as { type?: unknown })?.type)
          .filter((t): t is string => typeof t === "string"),
      );
      // A detour road event is never a situation of its own: it stays a detour
      // for the assembler to attach to the situation it serves.
      const { type, category, isPlanned } =
        eventType === "detour" ? coarseType("detour") : coarseOf(classification);

      const vehicleImpact =
        typeof props.vehicle_impact === "string" ? props.vehicle_impact : undefined;
      known(VEHICLE_IMPACTS, vehicleImpact, unread);
      const roadState = vehicleImpactToRoadState(vehicleImpact);

      const { laneStatuses, closed, total } = parseLanes(props.lanes, unread);
      // 3.1's deprecated `total_num_lanes` counts the lanes of the road where no
      // lane is listed; it says nothing of how many are closed.
      const totalNumLanes = props["total_num_lanes"];
      const roadLanes =
        total === 0 && Number.isInteger(totalNumLanes) && (totalNumLanes as number) > 0
          ? (totalNumLanes as number)
          : undefined;

      const derivedRoadState = roadState === "open" ? undefined : roadState;

      const severity = deriveSeverity({
        roadState: derivedRoadState,
        lanesAffected: total > 0 ? { closed, total } : undefined,
      });

      const lanesAffected: RoadEvent["lanesAffected"] =
        vehicleImpact != null || laneStatuses.length > 0
          ? {
              ...(total > 0 ? { total, closed } : {}),
              ...(roadLanes !== undefined ? { total: roadLanes } : {}),
              ...(laneStatuses.length > 0 ? { lanes: laneStatuses } : {}),
              ...(vehicleImpact != null ? { vehicleImpact } : {}),
            }
          : undefined;

      localCounter++;
      const rawId = rawIdOf(feature, props) ?? `wzdx-${localCounter}`;
      const dataSourceId = coreDetails.data_source_id;
      const featureId = qualified(dataSourceId, rawId);
      // A related road event outside the feed is taken to be the same data
      // source's.
      const idOf = (id: string) => index.ids.get(id) ?? qualified(dataSourceId, id);
      const related = relatedOf(coreDetails, featureId, idOf, index);

      const roads = parseRoads(coreDetails, props);
      const recordTime =
        (typeof coreDetails.update_date === "string" && coreDetails.update_date) ||
        (typeof coreDetails.creation_date === "string" && coreDetails.creation_date) ||
        undefined;
      const hasDescription =
        typeof coreDetails.description === "string" && !!coreDetails.description;
      const lifecycle = lifecycleOf(props.event_status, unread);
      const workersPresent = flagOf(props.worker_presence?.are_workers_present, unread);
      const workerPresence = workerPresenceOf(props.worker_presence, unread);
      const typesOfWorkDone = typesOfWorkOf(props.types_of_work);
      const startVerified = verifiedOf(
        props.is_start_date_verified,
        props.start_date_accuracy,
        TIME_VERIFICATIONS,
        unread,
      );
      const endVerified = verifiedOf(
        props.is_end_date_verified,
        props.end_date_accuracy,
        TIME_VERIFICATIONS,
        unread,
      );
      const positionVerified = {
        start: verifiedOf(
          props.is_start_position_verified,
          props.beginning_accuracy,
          SPATIAL_VERIFICATIONS,
          unread,
        ),
        end: verifiedOf(
          props.is_end_position_verified,
          props.ending_accuracy,
          SPATIAL_VERIFICATIONS,
          unread,
        ),
      };
      const locationMethod = known(
        LOCATION_METHODS,
        props.location_method ?? sourceLocationMethod(dataSourceId),
        unread,
      );

      out.push({
        id: `${src.id}:${featureId}`,
        source: src.id,
        sourceFormat: "wzdx",
        domain: "roads",
        kind: "event",
        situation: {
          ...(classification !== undefined ? { classification } : {}),
          ...(recordTime !== undefined ? { sourceUpdatedAt: recordTime } : {}),
          ...(hasDescription ? {} : { headlineFromSource: false as const }),
          ...(lifecycle.validityStatus !== undefined
            ? { validityStatus: lifecycle.validityStatus }
            : {}),
          ...(startVerified !== undefined ? { startVerified } : {}),
          ...(endVerified !== undefined ? { endVerified } : {}),
        },
        type,
        subtype: typesOfWork[0] ?? eventType,
        category,
        isPlanned,
        severity,
        severitySource: "derived",
        status: lifecycle.status,
        geometry,
        direction: typeof coreDetails.direction === "string" ? coreDetails.direction : undefined,
        // `undefined` is a road without a signed direction, where the
        // geometry's order is the direction of travel.
        ...(coreDetails.direction === "undefined"
          ? { directionRef: { value: "positive" as const, basis: "geometry" as const } }
          : {}),
        roads,
        roadState: derivedRoadState,
        lanesAffected,
        speedLimitKph: speedLimitOf(props, src.speedUnit, unread),
        restrictions: parseRestrictions(props.restrictions, unread),
        workersPresent,
        ...(workerPresence !== undefined ? { workerPresence } : {}),
        ...(typesOfWorkDone !== undefined ? { typesOfWork: typesOfWorkDone } : {}),
        ...(locationMethod !== undefined
          ? {
              locationMethod: locationMethod.replaceAll("-", "_") as NonNullable<
                RoadEvent["locationMethod"]
              >,
            }
          : {}),
        ...(positionVerified.start !== undefined || positionVerified.end !== undefined
          ? {
              positionVerified: {
                ...(positionVerified.start !== undefined ? { start: positionVerified.start } : {}),
                ...(positionVerified.end !== undefined ? { end: positionVerified.end } : {}),
              },
            }
          : {}),
        workZoneType: workZoneTypeOf(props.work_zone_type, unread),
        ...(typeof coreDetails.name === "string" && coreDetails.name
          ? { label: coreDetails.name }
          : {}),
        relatedIds: relatedIdsOf(related),
        relatedEvents: relatedEventsOf(related, unread),
        confidence: confidenceFrom(props),
        sourceRaw: feature.properties as Record<string, unknown>,
        headline:
          typeof coreDetails.description === "string" && coreDetails.description
            ? coreDetails.description
            : type,
        description:
          typeof coreDetails.description === "string" ? coreDetails.description : undefined,
        validFrom:
          typeof props.start_date === "string" && props.start_date ? props.start_date : null,
        validTo: typeof props.end_date === "string" && props.end_date ? props.end_date : null,
        origin: feedOrigin(src),
        dataUpdatedAt: recordTime ?? new Date().toISOString(),
        fetchedAt: new Date().toISOString(),
        isStale: false,
      });
    } catch (err) {
      coreLog.warn("[wzdx] skipped malformed feature:", feature?.id, err);
      skip("malformed");
    }
  }

  recordSkipped(src.id, "unknown_value", unread.count);

  return latestById(out);
}
