import type { GeoJsonGeometry } from "@openconditions/core";
import { coreLog, normaliseSeverity, scheduleTimezoneForGeometry } from "@openconditions/core";
import { recordSkipped } from "@openconditions/ingest-framework";
import { OPEN511, open511Classification } from "@openconditions/model-roads";
import { dedupeRoadEvents } from "./dedupe.js";
import type { RoadEvent, RoadRef } from "./model.js";
import { buildLocalSchedule, isoDayToICal, type LocalSchedule, withTimezone } from "./schedule.js";
import { coarseOf } from "./situation/classes.js";
import { usableGeometry } from "./situation/location.js";
import type { SourceDescriptor } from "./types.js";

interface Open511Road {
  name?: string;
  from?: string;
  to?: string;
  direction?: string;
  state?: string;
  lanes_open?: number;
  lanes_closed?: number;
}

interface Open511Area {
  name?: string;
  url?: string;
}

interface Open511RecurringSchedule {
  days?: number[];
  daily_start_time?: string;
  daily_end_time?: string;
  start_date?: string;
  end_date?: string;
}

interface Open511Schedule {
  intervals?: string[];
  recurring_schedules?: Open511RecurringSchedule[];
}

interface Open511Event {
  id?: string;
  status?: string;
  headline?: string;
  description?: string;
  event_type?: string;
  event_subtypes?: unknown;
  severity?: string;
  geography?: GeoJsonGeometry;
  roads?: Open511Road[];
  areas?: Open511Area[];
  grouped_events?: unknown;
  schedule?: Open511Schedule;
  updated?: string;
  [key: string]: unknown;
}

/** Open511 recurring_schedules → local schema.org Schedule windows (zone-less;
 * stamped at assembly). `days` are ISO weekday numbers (1=Mon..7=Sun). */
function parseRecurring(schedule: Open511Schedule | undefined): LocalSchedule[] | undefined {
  const rs = schedule?.recurring_schedules;
  if (!Array.isArray(rs) || rs.length === 0) return undefined;
  const out = rs.map((r) => {
    const byDay = Array.isArray(r.days)
      ? r.days
          .filter((d): d is number => typeof d === "number")
          .map(isoDayToICal)
          .filter((d): d is string => !!d)
      : undefined;
    return buildLocalSchedule({
      startDate: typeof r.start_date === "string" ? r.start_date : undefined,
      endDate: typeof r.end_date === "string" ? r.end_date : undefined,
      startTime: typeof r.daily_start_time === "string" ? r.daily_start_time : undefined,
      endTime: typeof r.daily_end_time === "string" ? r.daily_end_time : undefined,
      byDay: byDay && byDay.length > 0 ? byDay : undefined,
    });
  });
  return out.length > 0 ? out : undefined;
}

function firstSubtype(event_subtypes: unknown): string | undefined {
  return Array.isArray(event_subtypes) && typeof event_subtypes[0] === "string"
    ? event_subtypes[0]
    : undefined;
}

/** Single event-level direction when all roads agree (ignoring NONE/empty). */
function directionFromRoads(roads: Open511Road[] | undefined): string | undefined {
  const dirs = new Set(
    (roads ?? [])
      .map((r) => r.direction)
      .filter((d): d is string => typeof d === "string" && d !== "" && d.toUpperCase() !== "NONE"),
  );
  return dirs.size === 1 ? [...dirs][0] : undefined;
}

function lanesFromRoads(roads: Open511Road[] | undefined): RoadEvent["lanesAffected"] | undefined {
  let closed = 0;
  let open = 0;
  let has = false;
  for (const r of roads ?? []) {
    if (typeof r.lanes_closed === "number") {
      closed += r.lanes_closed;
      has = true;
    }
    if (typeof r.lanes_open === "number") {
      open += r.lanes_open;
      has = true;
    }
  }
  if (!has) return undefined;
  const total = closed + open;
  return { closed, ...(total > 0 ? { total } : {}) };
}

function regionsFromAreas(areas: Open511Area[] | undefined): string[] | undefined {
  const names = (areas ?? [])
    .map((a) => a?.name)
    .filter((n): n is string => typeof n === "string" && n !== "");
  return names.length > 0 ? names : undefined;
}

/**
 * Open511 areas[].url is often a stable GeoNames feature page
 * (e.g. https://www.geonames.org/8630138). Pull the numeric id from the first
 * such area into a portable external reference.
 */
function geonamesExternalFromAreas(
  areas: Open511Area[] | undefined,
): { system: string; code: string } | undefined {
  for (const a of areas ?? []) {
    const url = a?.url;
    if (typeof url !== "string") continue;
    const match = url.match(/(?:^|\/\/)(?:www\.)?geonames\.org\/(\d+)/i);
    if (match?.[1]) return { system: "geonames", code: match[1] };
  }
  return undefined;
}

/** Open511 `+linear_reference_km` → km milepost; -1/0 are no-reference sentinels. */
function milepostFromLinearReference(
  extensionFields: Record<string, unknown> | undefined,
): number | undefined {
  const raw = extensionFields?.["+linear_reference_km"];
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0) return undefined;
  return raw;
}

function groupedRelatedIds(grouped: unknown): string[] | undefined {
  if (!Array.isArray(grouped)) return undefined;
  const ids = grouped.filter((g): g is string => typeof g === "string");
  return ids.length > 0 ? ids : undefined;
}

interface Open511Payload {
  events?: Open511Event[];
  [key: string]: unknown;
}

function localId(rawId: string): string {
  const lastSlash = rawId.lastIndexOf("/");
  return lastSlash >= 0 ? rawId.slice(lastSlash + 1) : rawId;
}

function parseSchedule(schedule: Open511Schedule | undefined): {
  validFrom: string | null;
  validTo: string | null;
} {
  const interval = schedule?.intervals?.[0];
  if (!interval) return { validFrom: null, validTo: null };

  const slashIdx = interval.indexOf("/");
  if (slashIdx < 0) return { validFrom: interval, validTo: null };

  return {
    validFrom: interval.slice(0, slashIdx) || null,
    validTo: interval.slice(slashIdx + 1) || null,
  };
}

function parseRoads(roads: Open511Road[] | undefined): RoadRef[] {
  if (!roads || roads.length === 0) return [];

  // A field of another type than the text Open511 gives it says nothing.
  const textOf = (value: unknown) => (typeof value === "string" ? value : undefined);
  return roads.map((r) => {
    const ref: RoadRef = { name: textOf(r?.name) ?? "" };
    const from = textOf(r?.from);
    const to = textOf(r?.to);
    const direction = textOf(r?.direction);
    if (from !== undefined) ref.from = from;
    if (to !== undefined) ref.to = to;
    if (direction !== undefined) ref.direction = direction;
    return ref;
  });
}

/** Open511 road `state` enum → canonical roadState (worst across all roads). */
function open511RoadState(state: string | undefined): RoadEvent["roadState"] | undefined {
  switch (state?.toUpperCase()) {
    case "CLOSED":
    case "ALL_LANES_CLOSED":
      return "closed";
    case "SOME_LANES_CLOSED":
      return "some_lanes_closed";
    case "SINGLE_LANE_ALTERNATING":
      return "single_lane_alternating";
    case "ALL_LANES_OPEN":
      return "open";
    default:
      return undefined;
  }
}

const ROAD_STATE_SEVERITY: NonNullable<RoadEvent["roadState"]>[] = [
  "open",
  "single_lane_alternating",
  "some_lanes_closed",
  "closed",
];

/** How many of the roads state a `state` the vocabulary does not hold. */
function unknownRoadStates(roads: Open511Road[] | undefined): number {
  return (roads ?? []).filter(
    (r) =>
      typeof r?.state === "string" && r.state !== "" && open511RoadState(r.state) === undefined,
  ).length;
}

function roadStateFromRoads(roads: Open511Road[] | undefined): RoadEvent["roadState"] | undefined {
  let worst: RoadEvent["roadState"] | undefined;
  for (const r of roads ?? []) {
    const s = open511RoadState(r.state);
    if (
      s &&
      (worst == null || ROAD_STATE_SEVERITY.indexOf(s) > ROAD_STATE_SEVERITY.indexOf(worst))
    ) {
      worst = s;
    }
  }
  return worst;
}

function collectExtensionFields(ev: Open511Event): Record<string, unknown> | undefined {
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(ev)) {
    if (key.startsWith("+")) {
      out[key] = ev[key];
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

const STATUSES = {
  ACTIVE: "active",
  INACTIVE: "inactive",
  ARCHIVED: "archived",
  CANCELLED: "cancelled",
} as const;

/** An event's status; one the vocabulary does not hold reads as active. */
function open511Status(raw: string | undefined): (typeof STATUSES)[keyof typeof STATUSES] {
  const key = raw?.toUpperCase() ?? "";
  return Object.hasOwn(STATUSES, key) ? STATUSES[key as keyof typeof STATUSES] : "active";
}

const EVENT_TYPES = new Set<string>(OPEN511.eventTypes);
const SEVERITIES = new Set<string>(OPEN511.severities);

/**
 * How many of an event's enumerated values the Open511 vocabularies do not
 * hold: its status, event type, severity and each road's state. The event is
 * published without them.
 */
function unknownValuesOf(ev: Open511Event): number {
  const unknown = (raw: unknown, known: (v: string) => boolean) =>
    typeof raw === "string" && raw.trim() !== "" && !known(raw.trim().toUpperCase()) ? 1 : 0;
  return (
    unknown(ev.status, (v) => Object.hasOwn(STATUSES, v)) +
    unknown(ev.event_type, (v) => EVENT_TYPES.has(v)) +
    unknown(ev.severity, (v) => SEVERITIES.has(v)) +
    unknownRoadStates(Array.isArray(ev.roads) ? ev.roads : undefined)
  );
}

/**
 * Parse an Open511 JSON feed and return an array of RoadEvent observations.
 * Events with no usable geometry are left out and counted as such; events
 * with no id, or that cannot be read, as malformed. Extension fields
 * (prefixed with "+") are collected into externalRefs. The result is deduped
 * before return.
 */
export function parseOpen511(json: string | Buffer | object, src: SourceDescriptor): RoadEvent[] {
  let payload: Open511Payload | null;
  try {
    const str = Buffer.isBuffer(json) ? json.toString("utf8") : json;
    payload = (typeof str === "string" ? JSON.parse(str) : str) as Open511Payload | null;
  } catch (err) {
    coreLog.warn("[open511] failed to parse JSON input:", err);
    return [];
  }

  if (payload === null) throw new Error("[open511] null JSON document");
  const events = payload.events;
  if (!Array.isArray(events) || events.length === 0) return [];

  const out: RoadEvent[] = [];
  let skippedNoGeometry = 0;
  let malformed = 0;
  let unknownValues = 0;

  for (const ev of events) {
    try {
      const geometry = usableGeometry(ev.geography);
      if (geometry === undefined) {
        skippedNoGeometry++;
        continue;
      }
      // The id is what every later poll names the event by; one made up per
      // poll would publish the same event anew each time.
      if (typeof ev.id !== "string" || ev.id.trim() === "") {
        malformed++;
        continue;
      }

      const eventType = typeof ev.event_type === "string" ? ev.event_type : "";
      const classification = open511Classification(
        eventType,
        Array.isArray(ev.event_subtypes)
          ? ev.event_subtypes.filter((s): s is string => typeof s === "string")
          : [],
      );
      const { type, category, isPlanned } = coarseOf(classification);

      const severityRaw = typeof ev.severity === "string" ? ev.severity : "UNKNOWN";
      const { validFrom, validTo } = parseSchedule(ev.schedule);

      const eventLocalId = localId(ev.id);

      const extensionFields = collectExtensionFields(ev);
      const geonamesExternal = geonamesExternalFromAreas(ev.areas);
      const externalRefs: RoadEvent["externalRefs"] | undefined =
        extensionFields || geonamesExternal
          ? {
              ...(extensionFields ? { linear: extensionFields } : {}),
              ...(geonamesExternal ? { external: geonamesExternal } : {}),
            }
          : undefined;

      const roads = parseRoads(ev.roads);
      const milepostFrom = milepostFromLinearReference(extensionFields);
      if (milepostFrom != null && roads[0]) {
        roads[0].milepostFrom = milepostFrom;
      }

      const hasHeadline = typeof ev.headline === "string" && !!ev.headline;

      const event: RoadEvent = {
        id: `${src.id}:${eventLocalId}`,
        source: src.id,
        sourceFormat: "open511",
        domain: "roads",
        kind: "event",
        situation: {
          ...(classification !== undefined ? { classification } : {}),
          ...(typeof ev.updated === "string" ? { sourceUpdatedAt: ev.updated } : {}),
          ...(hasHeadline ? {} : { headlineFromSource: false as const }),
          ...(typeof ev.severity === "string" && ev.severity.trim()
            ? { severityRaw: ev.severity.trim() }
            : {}),
        },
        type,
        subtype: firstSubtype(ev.event_subtypes) ?? eventType ?? undefined,
        category,
        isPlanned,
        ...normaliseSeverity(severityRaw, { format: "open511" }),
        status: open511Status(ev.status),
        geometry,
        direction: directionFromRoads(ev.roads),
        roads,
        roadState: roadStateFromRoads(ev.roads),
        lanesAffected: lanesFromRoads(ev.roads),
        regions: regionsFromAreas(ev.areas),
        relatedIds: groupedRelatedIds(ev.grouped_events),
        headline: typeof ev.headline === "string" && ev.headline ? ev.headline : type,
        description: typeof ev.description === "string" ? ev.description : undefined,
        schedule: withTimezone(parseRecurring(ev.schedule), scheduleTimezoneForGeometry(geometry)),
        validFrom,
        validTo,
        externalRefs,
        sourceRaw: ev as Record<string, unknown>,
        origin: {
          kind: "feed",
          attribution: {
            provider: src.attribution,
            license: src.license,
            url: src.licenseUrl,
          },
        },
        dataUpdatedAt: typeof ev.updated === "string" ? ev.updated : new Date().toISOString(),
        fetchedAt: new Date().toISOString(),
        isStale: false,
      };
      unknownValues += unknownValuesOf(ev);
      out.push(event);
    } catch (err) {
      malformed++;
      coreLog.warn("[open511] skipped malformed event:", ev?.["id"], err);
    }
  }

  if (skippedNoGeometry > 0) {
    coreLog.debug(`[open511] skipped ${skippedNoGeometry} event(s) with no usable geometry`);
    // Also counted per source so the loss shows up in GET /feeds/status.
    recordSkipped(src.id, "no_geometry", skippedNoGeometry);
  }
  recordSkipped(src.id, "malformed", malformed);
  recordSkipped(src.id, "unknown_value", unknownValues);

  return dedupeRoadEvents(out);
}
