import { type GeoJsonGeometry, scheduleTimezoneForGeometry } from "@openconditions/core";
import { accountFor, jsonOf, recordSkipped } from "@openconditions/ingest-framework/importer";
import {
  CARS_SITUATIONS,
  carsClassification,
  type RoadClassification,
} from "@openconditions/model-roads";
import { skipEvent } from "./event-skips.js";
import { feedOrigin } from "./feed-origin.js";
import type { LaneStatus, RoadEvent } from "./model.js";
import { buildLocalSchedule, jsDayToICal, type LocalSchedule, withTimezone } from "./schedule.js";
import { coarseOf } from "./situation/classes.js";
import { entryOf, usableGeometry } from "./situation/location.js";
import {
  endSaidOver,
  type RoadSnapshotError,
  type RoadSnapshotRecord,
  type RoadSnapshotReport,
  readableOf,
  reconcileRoadSnapshots,
  snapshotFingerprint,
} from "./snapshot.js";
import positiveDirections from "./snapshots/nysdot-positive-directions.json" with { type: "json" };
import type { SourceDescriptor } from "./types.js";

/**
 * Castle Rock's CARS events API (`/carsapi_v1/api/events`), the TMDD-based
 * successor of the IBI 511 API behind 511NY. The body is a JSON array of
 * events, each with its headline phrase, the publisher's description, a
 * priority, one detail element (times, phrases, further text, lanes, link
 * locations, recurring times) and the event's drawn geometry. Winter road
 * conditions are events of their own headline category; a segment that
 * reports nothing adverse is accounted for as ended, so an off-season
 * snapshot publishes no condition rather than failing.
 */

interface CarsTime {
  time?: number;
  timeZoneId?: string;
}

interface CarsPhrase {
  category?: string;
  code?: string;
}

interface CarsDescription {
  "description-type"?: string;
  kind?: CarsPhrase;
  description?: string;
}

interface CarsLocation {
  "location-type"?: string;
  "link-direction"?: string;
  "link-alignment"?: string;
  "route-designator"?: string;
  "segment-names"?: string[];
  "landmark-name"?: string;
}

interface CarsLanes {
  "lanes-type"?: string;
  "lanes-impact-type"?: string;
  "total-original"?: number;
  "total-affected"?: number;
  "lanes-affected"?: boolean[];
}

interface CarsRecurrentTime {
  period?: { "days-of-week"?: { bits?: number } };
  "schedule-times"?: {
    startTimeLT?: { hour?: number; minute?: number };
    stopTimeLT?: { hour?: number; minute?: number };
  }[];
}

interface CarsDetail {
  access?: string;
  "start-time"?: CarsTime;
  "end-time"?: CarsTime;
  "update-time"?: CarsTime;
  descriptions?: CarsDescription[];
  locations?: CarsLocation[];
  lanes?: CarsLanes[];
  "recurrent-times"?: CarsRecurrentTime[];
}

interface CarsEvent {
  "event-id"?: string;
  headline?: CarsPhrase;
  description?: string;
  priority?: number;
  "update-number"?: number;
  "update-time"?: CarsTime;
  status?: string;
  details?: CarsDetail[];
  geometry?: GeoJsonGeometry;
  counties?: string[];
}

const LANG = "en";

/** The headline category of a winter road condition segment. */
const ROAD_CONDITIONS = "nysdot-road-conditions";

/** Message statuses that end an event rather than state it. */
const ENDED_STATUSES = new Set([
  "ENDED",
  "CANCELLED",
  "CANCELED",
  "DELETED",
  "EXPIRED",
  "ARCHIVED",
]);

/** The access level of an event published for everyone; any other is withheld. */
const PUBLIC_ACCESS = "PUBLIC_DOMAIN";

/**
 * Winter condition codes that report nothing adverse: a clear road, or no
 * report from the segment's plow route yet.
 */
const NOMINAL_CONDITION =
  /^(no active reporting|update pending|no report|bare( pavement| and dry)?|dry|clear|good( winter driving)?( conditions)?)$/;

/** A winter condition code's classification, by the surface it names; undefined when nominal. */
function conditionClassification(code: string): RoadClassification | undefined {
  if (NOMINAL_CONDITION.test(code)) return undefined;
  if (/closed|impassable|travel not advised/.test(code)) {
    return { kind: "closure", type: "closure", subtype: "full" };
  }
  if (/ice|icy/.test(code)) return { kind: "road_condition", type: "surface", subtype: "icy" };
  if (/slush/.test(code)) return { kind: "road_condition", type: "surface", subtype: "slush" };
  if (/snow/.test(code))
    return { kind: "road_condition", type: "surface", subtype: "snow_covered" };
  if (/wet/.test(code)) return { kind: "road_condition", type: "surface", subtype: "wet" };
  return { kind: "road_condition", type: "surface" };
}

/** CARS priority 1 (most urgent) to 10, by 511NY's crosswalk: major 1, intermediate 3, minor 6. */
function severityOf(priority: number | undefined): RoadEvent["severity"] {
  if (priority === undefined || !Number.isInteger(priority) || priority < 1) return "unknown";
  if (priority === 1) return "high";
  if (priority <= 5) return "medium";
  return "low";
}

const instantOf = (t: CarsTime | undefined): string | undefined =>
  typeof t?.time === "number" && Number.isFinite(t.time)
    ? new Date(t.time).toISOString()
    : undefined;

/** The IANA zone the event states its times in. */
function zoneOf(detail: CarsDetail, event: CarsEvent): string | undefined {
  for (const t of [detail["start-time"], detail["end-time"], event["update-time"]]) {
    if (t?.timeZoneId?.includes("/")) return t.timeZoneId;
  }
  return undefined;
}

const OPPOSITE: Readonly<Record<string, string>> = { N: "S", S: "N", E: "W", W: "E" };
const ALIGNMENT: Readonly<Record<string, string>> = {
  NORTHBOUND: "N",
  SOUTHBOUND: "S",
  EASTBOUND: "E",
  WESTBOUND: "W",
};
const BOUND: Readonly<Record<string, string>> = {
  N: "northbound",
  S: "southbound",
  E: "eastbound",
  W: "westbound",
};
const POSITIVE: Readonly<Record<string, string>> = positiveDirections.routes;

/**
 * The travel direction a link location states: CARS gives it relative to the
 * route's positive direction, which the link's alignment names, else NYSDOT's
 * table of each route's positive direction.
 */
function directionOf(location: CarsLocation): string | undefined {
  const link = location["link-direction"];
  if (link === "BOTH_DIRECTIONS") return "both directions";
  if (link !== "POSITIVE_DIRECTION" && link !== "NEGATIVE_DIRECTION") return undefined;
  const positive =
    entryOf(ALIGNMENT, location["link-alignment"]) ??
    entryOf(POSITIVE, location["route-designator"]);
  if (positive === undefined) return undefined;
  const cardinal = link === "POSITIVE_DIRECTION" ? positive : OPPOSITE[positive];
  return cardinal !== undefined ? BOUND[cardinal] : undefined;
}

/**
 * The lanes a closure takes: the first through-lane statement's counts and,
 * when it lists them, each lane's state. A closed shoulder takes no lane.
 */
function lanesOf(detail: CarsDetail): Pick<RoadEvent, "lanesAffected" | "roadState"> {
  const lanes = (detail.lanes ?? []).find(
    (l) => l["lanes-impact-type"] === "CLOSED" && !/SHOULDER/.test(l["lanes-type"] ?? ""),
  );
  if (lanes === undefined) return {};
  const total = lanes["total-original"];
  const closed = lanes["total-affected"];
  const each: LaneStatus[] = (lanes["lanes-affected"] ?? []).map((affected, i) => ({
    index: i + 1,
    status: affected ? "closed" : "open",
  }));
  const allClosed = total !== undefined && closed !== undefined && closed >= total;
  return {
    lanesAffected: {
      ...(total === undefined ? {} : { total }),
      ...(closed === undefined ? {} : { closed }),
      ...(each.length > 0 ? { lanes: each } : {}),
    },
    roadState:
      allClosed && lanes["lanes-type"] === "THROUGH_LANES" ? "closed" : "some_lanes_closed",
  };
}

const hhmm = (t: { hour?: number; minute?: number } | undefined): string | undefined =>
  t !== undefined && Number.isInteger(t.hour) && Number.isInteger(t.minute)
    ? `${String(t.hour).padStart(2, "0")}:${String(t.minute).padStart(2, "0")}`
    : undefined;

/**
 * The event's recurring active times: TMDD days of week as bits from Sunday
 * (bit 0) to Saturday, each with its daily local window, within the event's
 * span.
 */
function schedulesOf(
  detail: CarsDetail,
  validFrom: string | undefined,
  validTo: string | undefined,
): LocalSchedule[] | undefined {
  const out = (detail["recurrent-times"] ?? []).flatMap((r) => {
    const bits = r.period?.["days-of-week"]?.bits;
    const byDay =
      typeof bits === "number" && bits > 0 && bits < 127
        ? [0, 1, 2, 3, 4, 5, 6].flatMap((d) => {
            if (!((bits >> d) & 1)) return [];
            const day = jsDayToICal(d);
            return day !== undefined ? [day] : [];
          })
        : undefined;
    return (r["schedule-times"] ?? []).flatMap((t) => {
      const startTime = hhmm(t.startTimeLT);
      const endTime = hhmm(t.stopTimeLT);
      if (startTime === undefined || endTime === undefined) return [];
      return [
        buildLocalSchedule({
          ...(validFrom === undefined ? {} : { startDate: validFrom }),
          ...(validTo === undefined ? {} : { endDate: validTo }),
          startTime,
          endTime,
          ...(byDay === undefined ? {} : { byDay }),
        }),
      ];
    });
  });
  return out.length > 0 ? out : undefined;
}

const text = (value: string) => [{ lang: LANG, text: value }];

/**
 * The description's lead, `<road> <direction>: <phrase>`: CARS writes every
 * description as that sentence followed by the location, details and times.
 * A description of another shape is its own lead.
 */
function leadOf(description: string): string {
  const end = description.indexOf(". ");
  const lead = end < 0 ? description : description.slice(0, end);
  return lead.includes(": ") ? lead.replace(/\.$/, "") : description;
}

/** One event as its situation: the publisher's classification, place, times, lanes and text. */
function carsEvent(
  id: string,
  ev: CarsEvent,
  detail: CarsDetail,
  geometry: GeoJsonGeometry,
  classification: RoadClassification | undefined,
  condition: boolean,
  src: SourceDescriptor,
  fetchedAt: string,
): RoadEvent {
  const coarse = coarseOf(classification);
  const links = (detail.locations ?? []).filter((l) => l["location-type"] === "LinkLocation");
  const roads = links.flatMap((l) => {
    const name = l["route-designator"];
    if (typeof name !== "string" || name === "") return [];
    const direction = directionOf(l);
    return [{ name, ...(direction === undefined ? {} : { direction }) }];
  });
  const directions = new Set(roads.flatMap((r) => (r.direction ? [r.direction] : [])));
  const updated = instantOf(ev["update-time"]) ?? instantOf(detail["update-time"]);
  const validFrom = condition ? undefined : instantOf(detail["start-time"]);
  const validTo = condition ? undefined : instantOf(detail["end-time"]);
  const zone = zoneOf(detail, ev);
  const description = ev.description?.trim() || undefined;
  const comments = (detail.descriptions ?? []).flatMap((d) =>
    d["description-type"] === "AdditionalTextDescription" && d.description?.trim()
      ? [{ type: "public" as const, text: text(d.description.trim()) }]
      : [],
  );
  const severity = condition ? "unknown" : severityOf(ev.priority);
  const closure = classification?.kind === "closure";
  const lanes = lanesOf(detail);
  const lead = description === undefined ? undefined : leadOf(description);
  const headline = lead ?? roads[0]?.name ?? ev.headline?.code ?? coarse.type;
  const schedule = withTimezone(
    schedulesOf(detail, validFrom, validTo),
    zone ?? scheduleTimezoneForGeometry(geometry),
  );
  return {
    id: `${src.id}:${id}`,
    source: src.id,
    sourceFormat: "cars",
    domain: "roads",
    kind: "event",
    situation: {
      ...(classification === undefined ? {} : { classification }),
      ...(updated === undefined ? {} : { sourceUpdatedAt: updated }),
      ...(lead === undefined ? { headlineFromSource: false as const } : { headline: text(lead) }),
      ...(description === undefined ? {} : { description: text(description) }),
      ...(comments.length > 0 ? { comments } : {}),
      ...(ev.priority === undefined || condition ? {} : { severityRaw: String(ev.priority) }),
    },
    type: coarse.type,
    ...(ev.headline?.code ? { subtype: ev.headline.code } : {}),
    category: condition ? "conditions" : coarse.category,
    isPlanned: coarse.isPlanned,
    severity,
    severitySource: severity === "unknown" ? "derived" : "declared",
    status: "active",
    geometry,
    ...(directions.size === 1 ? { direction: [...directions][0] } : {}),
    roads,
    ...(closure && lanes.roadState === undefined ? { roadState: "closed" as const } : lanes),
    headline,
    ...(description === undefined ? {} : { description }),
    validFrom: validFrom ?? null,
    validTo: validTo ?? null,
    ...(schedule === undefined ? {} : { schedule }),
    ...(ev.counties && ev.counties.length > 0 ? { regions: [...ev.counties] } : {}),
    sourceRaw: ev as Record<string, unknown>,
    origin: feedOrigin(src),
    dataUpdatedAt: updated ?? fetchedAt,
    fetchedAt,
    isStale: false,
  };
}

/**
 * Whether an event names any phrase or headline category the CARS crosswalk
 * knows, including those it deliberately leaves unclassified. An event that
 * names some and none known is published without a classification.
 */
function namesKnownPhrase(phrases: readonly string[], category: string | undefined): boolean {
  const keys = [
    ...phrases.map((p) => p.trim().toLowerCase()),
    ...(category ? [`category:${category}`] : []),
  ];
  return keys.length === 0 || keys.some((key) => Object.hasOwn(CARS_SITUATIONS, key));
}

/** The version an event states, as far as it can be read. */
function versionOf(ev: CarsEvent): Pick<RoadSnapshotRecord, "version" | "versionTime"> {
  const update = ev["update-number"];
  return {
    version:
      typeof update === "number" && Number.isSafeInteger(update) && update >= 0 ? update : null,
    versionTime: instantOf(ev["update-time"]) ?? null,
  };
}

/** Account for one event: ended, withheld or nominal events are terminal, the rest accepted. */
function carsRecord(
  raw: unknown,
  sourcePath: string,
  src: SourceDescriptor,
  fetchedAt: string,
): { record?: RoadSnapshotRecord; error?: RoadSnapshotError } {
  const ev = (raw !== null && typeof raw === "object" ? raw : {}) as CarsEvent;
  const rawEventId = typeof ev["event-id"] === "string" ? ev["event-id"] : "";
  const localId = rawEventId.trim();
  if (localId === "") return { error: { code: "missing_identity", id: null, sourcePath } };
  const id = `${src.id}:${localId}`;
  const { version, versionTime } = versionOf(ev);
  const terminal = (why: string): { record: RoadSnapshotRecord } => ({
    record: {
      id,
      version,
      versionTime,
      fingerprint: `terminal:${id}:${why}:${version ?? ""}:${versionTime ?? ""}`,
      disposition: "terminal",
    },
  });
  // Each is looked for before what cannot be read of the rest refuses the event.
  if (ENDED_STATUSES.has((ev.status ?? "").toUpperCase())) return terminal("ended");
  const detail = ev.details?.[0] ?? {};
  // Whether it is for the public is for the publisher to say, and nobody can read what it says.
  if (detail.access !== undefined && typeof detail.access !== "string")
    return { error: { code: "malformed_record", id, sourcePath, version, versionTime } };
  if (detail.access !== undefined && detail.access !== PUBLIC_ACCESS) return terminal("withheld");
  const category = ev.headline?.category?.trim().toLowerCase();
  const condition = category === ROAD_CONDITIONS;
  const code = ev.headline?.code?.trim().toLowerCase() ?? "";
  const phrases = [
    ...(ev.headline?.code ? [ev.headline.code] : []),
    ...(detail.descriptions ?? []).flatMap((d) => (d.kind?.code ? [d.kind.code] : [])),
  ];
  const classification = condition
    ? conditionClassification(code)
    : carsClassification(phrases, category);
  if (condition && classification === undefined) return terminal("nominal");
  const geometry = usableGeometry(ev.geometry);
  if (geometry === undefined) {
    return {
      record: {
        id,
        version,
        versionTime,
        fingerprint: `unlocatable:${id}`,
        disposition: "unlocatable",
      },
    };
  }
  const event = carsEvent(
    rawEventId,
    ev,
    detail,
    geometry,
    classification,
    condition,
    src,
    fetchedAt,
  );
  if (!condition && classification === undefined && !namesKnownPhrase(phrases, category)) {
    recordSkipped(src.id, "unknown_value");
  }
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
}

/**
 * Every event of one CARS response with its disposition, for a feed that
 * declares the response its complete snapshot. A body that is no event array
 * is an error, never an empty snapshot.
 */
export function parseCarsSnapshot(
  input: string | Buffer,
  src: SourceDescriptor,
  opts: { fetchedAt?: string } = {},
): RoadSnapshotReport {
  const fetchedAt = opts.fetchedAt ?? new Date().toISOString();
  let data: unknown;
  try {
    data = jsonOf(input, "the event list");
  } catch {
    return {
      inputCount: 0,
      records: [],
      errors: [{ code: "invalid_json", id: null, sourcePath: "$" }],
    };
  }
  if (!Array.isArray(data)) {
    return {
      inputCount: 0,
      records: [],
      errors: [{ code: "invalid_envelope", id: null, sourcePath: "$" }],
    };
  }
  accountFor(input);
  const records: RoadSnapshotRecord[] = [];
  const errors: RoadSnapshotReport["errors"] = [];
  data.forEach((raw, index) => {
    const sourcePath = `$[${index}]`;
    try {
      const outcome = carsRecord(raw, sourcePath, src, fetchedAt);
      if (outcome.error) errors.push(outcome.error);
      if (outcome.record) records.push(outcome.record);
    } catch {
      // A field of another JSON type than CARS gives it (a number for a
      // status, null for a description) makes the event unreadable, not the
      // response.
      const id = (raw as CarsEvent | null)?.["event-id"];
      const named = typeof id === "string" && id.trim() !== "";
      errors.push({
        code: "malformed_record",
        id: named ? `${src.id}:${id.trim()}` : null,
        sourcePath,
        ...(named ? versionOf(raw as CarsEvent) : {}),
      });
    }
  });
  for (const { id, disposition } of records)
    if (disposition === "unlocatable") skipEvent(src.id, "no_geometry", id);
  return { inputCount: data.length, records, errors };
}

/**
 * The current events of one CARS response, for a feed that declares no
 * complete snapshot. An event that cannot be read is left out and counted as
 * malformed.
 */
export function parseCars(input: string | Buffer, src: SourceDescriptor): RoadEvent[] {
  const report = readableOf(parseCarsSnapshot(input, src), src.id);
  const { observations, records } = reconcileRoadSnapshots([report]);
  endSaidOver(src.id, [report], records);
  return observations as RoadEvent[];
}
