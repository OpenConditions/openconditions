import type { GeoJsonGeometry } from "@openconditions/core";
import { coreLog, deriveSeverity } from "@openconditions/core";
import { recordSkipped } from "@openconditions/ingest-framework/importer";
import {
  localDateInZone,
  localTimeInZone,
  type Schedule,
  zonedWallClockToInstant,
} from "@openconditions/model";
import { AUTOBAHN_SITUATIONS, autobahnClassification } from "@openconditions/model-roads";
import { dedupeRoadEvents } from "./dedupe.js";
import { feedOrigin } from "./feed-origin.js";
import { isoDuration } from "./iso-duration.js";
import type { LaneStatus, Restriction, RoadEvent, RoadEventType, RoadRef } from "./model.js";
import { answerOf } from "./reader-fields.js";
import { type LocalSchedule, withTimezone } from "./schedule.js";
import { coarseType } from "./situation/classes.js";
import { usableGeometry } from "./situation/location.js";
import type { SourceDescriptor } from "./types.js";

interface AutobahnCoordinate {
  lat?: unknown;
  long?: unknown;
}

interface AutobahnGeometry {
  type?: string;
  coordinates?: unknown;
}

interface AutobahnItem {
  identifier?: unknown;
  id?: unknown;
  title?: unknown;
  subtitle?: unknown;
  description?: unknown;
  isBlocked?: unknown;
  startTimestamp?: unknown;
  coordinate?: AutobahnCoordinate;
  geometry?: AutobahnGeometry;
  delayTimeValue?: unknown;
  averageSpeed?: unknown;
  abnormalTrafficType?: unknown;
  [key: string]: unknown;
}

interface AutobahnPayload {
  [service: string]: AutobahnItem[] | undefined;
}

/**
 * The item's geometry: null when it states no position at all, undefined when
 * its geometry or coordinate is not a valid one.
 */
function parseGeometry(item: AutobahnItem): GeoJsonGeometry | null | undefined {
  const geo = item.geometry;
  if (geo && typeof geo === "object" && typeof geo.type === "string" && geo.coordinates != null) {
    return usableGeometry(geo);
  }

  const coord = item.coordinate;
  if (coord && typeof coord === "object" && coord.lat != null && coord.long != null) {
    return usableGeometry({ type: "Point", coordinates: [Number(coord.long), Number(coord.lat)] });
  }

  return null;
}

/** Autobahn titles lead with the road designation, e.g.
 * "A5 | Karlsruhe-Nord - Bruchsal" (Bundesstraßen use "B<n>"). */
function roadsFromTitle(title: string | undefined): RoadRef[] {
  const head = title?.split("|")[0]?.trim() ?? "";
  const m = head.match(/^([AB])\s?(\d+\w*)/i);
  if (!m?.[1] || !m[2]) return [];
  const ref = `${m[1].toUpperCase()}${m[2]}`;
  return [{ name: ref, ref }];
}

/** The Autobahn lane diagram (impact.symbols) → lane statuses; CLOSED/ARROW/
 * BREAKDOWN are lanes, BORDER/SEPARATE are dividers (ignored). */
function laneSymbolsToLanes(symbols: unknown): {
  lanes: LaneStatus[];
  closed: number;
  total: number;
} {
  const LANE = new Set(["CLOSED", "ARROW_UP", "ARROW_DOWN", "BREAKDOWN_LANE"]);
  const lanes: LaneStatus[] = [];
  let closed = 0;
  if (Array.isArray(symbols)) {
    for (const s of symbols) {
      if (typeof s !== "string" || !LANE.has(s)) continue;
      if (s === "CLOSED") closed++;
      lanes.push({
        index: lanes.length + 1,
        status: s === "CLOSED" ? "closed" : "open",
        ...(s === "BREAKDOWN_LANE" ? { type: "breakdown" } : {}),
      });
    }
  }
  return { lanes, closed, total: lanes.length };
}

/** routeRecommendation is a string or array of recommended-alternative strings. */
function detourFromRecommendation(raw: unknown): string | undefined {
  if (typeof raw === "string" && raw.trim() !== "") return raw.trim();
  if (Array.isArray(raw)) {
    const parts = raw.filter((x): x is string => typeof x === "string" && x.trim() !== "");
    return parts.length > 0 ? parts.join("; ") : undefined;
  }
  return undefined;
}

function hasFlowFields(item: AutobahnItem): boolean {
  return (
    item.delayTimeValue != null || item.averageSpeed != null || item.abnormalTrafficType != null
  );
}

function coerceTimestamp(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  if (raw.trim() === "") return null;

  // Date.parse may accept a dotted German date as month first in the host zone.
  const german = raw.trim().match(/^(\d{1,2})\.(\d{1,2})\.(\d{2,4})\s+(\d{1,2}):(\d{2})/);
  if (german) {
    const [, day, month, year, hour, minute] = german;
    if (day && month && year && hour && minute) {
      // German-format timestamps carry no offset → interpret as Europe/Berlin.
      return berlinWallClockToISO(year, month, day, hour, minute);
    }
  }

  const d = new Date(raw);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

function joinDescription(raw: unknown): string | undefined {
  if (!Array.isArray(raw)) {
    return typeof raw === "string" && raw ? raw : undefined;
  }
  const parts = (raw as unknown[]).filter(
    (s): s is string => typeof s === "string" && s.trim() !== "",
  );
  return parts.length > 0 ? parts.join("\n") : undefined;
}

/**
 * The description's location lines that place an item on a slip road: an
 * on- or off-ramp of a junction ("Auffahrt auf die A57: AS …", "Abfahrt von
 * der A4: AS …", also as either end of a "Von … nach …" span), or the
 * connector between two motorways inside an interchange ("Von A44: …; in
 * A44: AK Meerbusch auf die A57 in Richtung Krefeld; nach A57: …").
 */
const SLIP_ROAD_LOCATION_RES = [
  /^(?:Von\s+)?(?:Auffahrt auf die|Abfahrt von der)\s/,
  /^Von\s.*\snach\s+(?:Auffahrt auf die|Abfahrt von der)\s/,
  /^Von\s+[AB]\s?\d+\w*:[^;]*;\s*in\s+[AB]\s?\d+\w*:[^;]*\sauf die\s+[AB]\s?\d+/,
];

/**
 * The description's location lines that place an item on a carriageway: a
 * stretch of one motorway ("A61: Koblenz -> Mönchengladbach, zwischen …",
 * "A1: km 437.90 --> km 441.70"), or a span from one motorway stretch to
 * another ("Von A38: … nach A38: …"). A span from or to any other road
 * ("Von K1 (Deichstraße) nach A31: …") is a slip road's.
 */
const CARRIAGEWAY_LOCATION_RES = [
  /^[AB]\s?\d\w*(?:\/[AB]\s?\d\w*)*:\s/,
  /^Von\s+[AB]\s?\d\w*:[^;]*\snach\s+[AB]\s?\d\w*:\s/,
];

/**
 * Where the description's location lines place the item: on a slip road (see
 * `SLIP_ROAD_LOCATION_RES`), on a carriageway (`CARRIAGEWAY_LOCATION_RES`),
 * or nowhere they say. A slip-road line decides over a carriageway line, as a
 * connector's line names the motorways at both ends too.
 */
/**
 * Which slip road the description's location lines place the item on: the
 * `exit` a line leaves the motorway by ("Abfahrt von der …"), the `entry` it
 * joins it by ("Auffahrt auf die …"), or the `connector` between two
 * motorways. Lines that name both, or disagree, say none.
 */
function slipRoadOf(description: string | undefined): "exit" | "entry" | "connector" | undefined {
  const kinds = new Set<"exit" | "entry" | "connector">();
  for (const raw of (description ?? "").split("\n")) {
    const line = raw.trim();
    if (!SLIP_ROAD_LOCATION_RES.some((re) => re.test(line))) continue;
    const entry = line.includes("Auffahrt auf die");
    const exit = line.includes("Abfahrt von der");
    if (entry && exit) return undefined;
    kinds.add(entry ? "entry" : exit ? "exit" : "connector");
  }
  return kinds.size === 1 ? [...kinds][0] : undefined;
}

function locatedOn(description: string | undefined): "slip_road" | "carriageway" | undefined {
  const lines = (description ?? "").split("\n").map((line) => line.trim());
  if (lines.some((line) => SLIP_ROAD_LOCATION_RES.some((re) => re.test(line)))) return "slip_road";
  if (lines.some((line) => CARRIAGEWAY_LOCATION_RES.some((re) => re.test(line))))
    return "carriageway";
  return undefined;
}

// The feed exposes only `startTimestamp` (ISO) structurally; the end time and
// any recurring closure windows live in localized German prose, in a few fixed
// shapes. We parse them HERE (this adapter is German-only) into the canonical
// validFrom/validTo/schedule model — never in shared code — always resolving the
// wall-clock to an absolute instant in Europe/Berlin (DST-aware). Anything
// unrecognized is left null (fail-safe → treated as ongoing/active).

const BERLIN_TZ = "Europe/Berlin";

/** A local Berlin time. The provider also writes the following midnight as 24:00. */
function berlinWallClockToISO(
  year: string,
  month: string,
  day: string,
  hour: string,
  minute: string,
): string | null {
  if (Number(minute) > 59) return null;
  let date = localDate(year, month, day);
  if (hour === "24" && minute === "00") {
    const midnight = new Date(`${date}T00:00:00Z`);
    if (Number.isNaN(midnight.getTime()) || midnight.toISOString().slice(0, 10) !== date)
      return null;
    midnight.setUTCDate(midnight.getUTCDate() + 1);
    date = midnight.toISOString().slice(0, 10);
    hour = "00";
  }
  return (
    zonedWallClockToInstant(BERLIN_TZ, `${date}T${localTime(hour, minute)}`)?.toISOString() ?? null
  );
}

/** The day after a `YYYY-MM-DD` date. */
const nextDate = (date: string) =>
  new Date(Date.parse(`${date}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);

function pad2(s: string): string {
  return s.padStart(2, "0");
}
function localDate(year: string, month: string, day: string): string {
  return `${year.length === 2 ? `20${year}` : year}-${pad2(month)}-${pad2(day)}`;
}
function localTime(hour: string, minute: string): string {
  return `${pad2(hour)}:${pad2(minute)}`;
}

/** One listed window, `[start, end)` in epoch milliseconds. */
interface ListedWindow {
  start: number;
  end: number;
}

// The "gültig zu folgenden Zeiträumen" list comes in two phrasings:
//  - cross-date: "29.06.26 20:00 bis zum 30.06.26 05:00 Uhr" (overnight band) or
//    "11.05.26 00:00 Uhr bis zum 31.07.26 24:00 Uhr" (a continuous multi-day
//    span — the "Uhr" after the first time is optional)
//  - same-day: "01.07.26 von 09:00 bis 15:00 Uhr" (the `von` is optional in the wild)
const WINDOW_CROSS_DATE_RE =
  /(\d{1,2})\.(\d{1,2})\.(\d{2,4})\s+(\d{1,2}):(\d{2})(?:\s*Uhr)?\s+bis\s+zum\s+(\d{1,2})\.(\d{1,2})\.(\d{2,4})\s+(\d{1,2}):(\d{2})\s*Uhr/gi;
const WINDOW_SAME_DAY_RE =
  /(\d{1,2})\.(\d{1,2})\.(\d{2,4})\s+(?:von\s+)?(\d{1,2}):(\d{2})\s+bis\s+(\d{1,2}):(\d{2})\s*Uhr/gi;
// Single-phase "Beginn: 10.07.26 um 22:00 Uhr" / "Ende: 13.07.26 um 05:00 Uhr".
// `Ende:` matches the phase end, NOT "Ende der Gesamtmaßnahme:" (no "um … Uhr").
const BEGIN_RE = /Beginn:\s*(\d{1,2})\.(\d{1,2})\.(\d{2,4})\s+um\s+(\d{1,2}):(\d{2})\s*Uhr/i;
const END_RE = /Ende:\s*(\d{1,2})\.(\d{1,2})\.(\d{2,4})\s+um\s+(\d{1,2}):(\d{2})\s*Uhr/i;

type WallTime = [year: string, month: string, day: string, hour: string, minute: string];

/** The windows a description lists, and how many of its lines name no readable one. */
function listedWindows(description: string): { windows: ListedWindow[]; unread: number } {
  const windows: ListedWindow[] = [];
  let unread = 0;
  const append = (from: WallTime, to: WallTime, sameDay: boolean) => {
    const start = Date.parse(berlinWallClockToISO(...from) ?? "");
    let end = Date.parse(berlinWallClockToISO(...to) ?? "");
    // "13.08.26 von 22:00 bis 05:00 Uhr" ends on the morning after.
    if (sameDay && end <= start) {
      const [year, month, day, hour, minute] = to;
      const next = nextDate(localDate(year, month, day)).split("-") as [string, string, string];
      end = Date.parse(berlinWallClockToISO(...next, hour, minute) ?? "");
    }
    if (end > start) windows.push({ start, end });
    else unread++;
  };
  // Cross-date / overnight windows.
  for (const m of description.matchAll(WINDOW_CROSS_DATE_RE)) {
    const [, d1, mo1, y1, h1, mi1, d2, mo2, y2, h2, mi2] = m;
    if (!d1 || !mo1 || !y1 || !h1 || !mi1 || !d2 || !mo2 || !y2 || !h2 || !mi2) continue;
    append([y1, mo1, d1, h1, mi1], [y2, mo2, d2, h2, mi2], false);
  }
  // Same-day windows ("… von HH:MM bis HH:MM Uhr"). The two patterns are
  // structurally disjoint — a cross-date line has "bis zum <date>", never
  // "bis <time> Uhr" directly — so no window is double-counted.
  for (const m of description.matchAll(WINDOW_SAME_DAY_RE)) {
    const [, d, mo, y, h1, mi1, h2, mi2] = m;
    if (!d || !mo || !y || !h1 || !mi1 || !h2 || !mi2) continue;
    append([y, mo, d, h1, mi1], [y, mo, d, h2, mi2], true);
  }
  return { windows, unread };
}

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Schedules that are in effect exactly while a listed window is. Windows that
 * start at one local time on consecutive days and last equally long are one
 * daily recurrence, the usual run of nights. Every other window is one
 * occurrence, for as long as it lasts: a date left out is a day the road is open.
 * The length is the time that elapses, so the night of a clock change, an hour
 * shorter or longer by the same times, stands by itself.
 */
function windowsToSchedule(windows: readonly ListedWindow[]): LocalSchedule[] {
  const runs: { first: string; last: string; startTime: string; window: ListedWindow }[] = [];
  const length = ({ start, end }: ListedWindow) => end - start;
  for (const window of [...windows].sort((a, b) => a.start - b.start)) {
    const day = localDateInZone(new Date(window.start), BERLIN_TZ);
    const startTime = localTimeInZone(new Date(window.start), BERLIN_TZ).slice(0, 5);
    const run = runs.find(
      (r) =>
        r.startTime === startTime &&
        length(r.window) === length(window) &&
        length(window) < DAY_MS &&
        (nextDate(r.last) === day || r.last === day),
    );
    if (run) run.last = day;
    else runs.push({ first: day, last: day, startTime, window });
  }
  return runs.map(({ first, last, startTime, window }) => ({
    repeatFrequency: "P1D",
    startDate: first,
    endDate: last,
    startTime,
    ...(length(window) < DAY_MS
      ? { endTime: localTimeInZone(new Date(window.end), BERLIN_TZ).slice(0, 5) }
      : {}),
    duration: isoDuration(length(window)),
  }));
}

interface Temporal {
  validFrom: string | null;
  validTo: string | null;
  schedule?: Schedule[];
  /** Listed windows that could not be read. */
  unread?: number;
}

/**
 * Derive the structured validity from an Autobahn item. The end and any
 * recurring windows exist only as German prose: a multi-line "… bis zum … Uhr"
 * list → `schedule` and the outer bounds, or a single "Beginn:/Ende:" pair.
 * `startTimestamp` (ISO) is authoritative for the start, except over a list,
 * which says itself when it begins. A lone window is its bounds. Of a list with
 * a window that cannot be read the bounds alone are kept: a schedule without it
 * would state the road open.
 */
function extractTemporal(item: AutobahnItem, description: string | undefined): Temporal {
  const structuredStart = coerceTimestamp(item.startTimestamp);
  if (!description) return { validFrom: structuredStart, validTo: null };

  const { windows, unread } = listedWindows(description);
  if (windows.length > 0) {
    const first = Math.min(...windows.map(({ start }) => start));
    const last = Math.max(...windows.map(({ end }) => end));
    const declared = structuredStart === null ? first : Date.parse(structuredStart);
    const validFrom = Math.min(first, declared);
    const spans = new Set(windows.map(({ start, end }) => `${start}/${end}`));
    const bounds = {
      validFrom: new Date(validFrom).toISOString(),
      validTo: new Date(last).toISOString(),
    };
    if (unread > 0) return { ...bounds, unread };
    if (spans.size === 1 && validFrom === first) return bounds;
    // Autobahn is the German motorway feed → its local times are Europe/Berlin.
    return { ...bounds, schedule: withTimezone(windowsToSchedule(windows), BERLIN_TZ) };
  }

  const b = description.match(BEGIN_RE);
  const beginISO =
    b?.[1] && b[2] && b[3] && b[4] && b[5]
      ? berlinWallClockToISO(b[3], b[2], b[1], b[4], b[5])
      : null;
  const e = description.match(END_RE);
  const endISO =
    e?.[1] && e[2] && e[3] && e[4] && e[5]
      ? berlinWallClockToISO(e[3], e[2], e[1], e[4], e[5])
      : null;
  return { validFrom: structuredStart ?? beginISO, validTo: endISO, unread };
}

/** Dimension restrictions live in the prose, e.g. "Durchfahrtsbreite: 3.25 m"
 * (width) and "Durchfahrtshöhe"/"Durchfahrtshoehe" (height, rare). Decimals may
 * use a comma or a dot. */
function restrictionsFromDescription(description: string | undefined): Restriction[] {
  if (!description) return [];
  const restrictions: Restriction[] = [];
  const dims: [string, RegExp][] = [
    ["width", /Durchfahrtsbreite:\s*([\d.,]+)\s*m/i],
    ["height", /Durchfahrtsh(?:ö|oe)he:\s*([\d.,]+)\s*m/i],
  ];
  for (const [type, re] of dims) {
    const m = description.match(re);
    if (!m?.[1]) continue;
    const value = Number(m[1].replace(",", "."));
    if (!Number.isFinite(value)) continue;
    restrictions.push({ type, value, unit: "m" });
  }
  return restrictions;
}

/**
 * Parse an Autobahn GmbH JSON feed and return an array of RoadEvent observations.
 * Items lacking any position are left out and counted as having no geometry;
 * items whose coordinate does not parse, or that cannot be read, as malformed.
 * A `display_type` or `abnormalTrafficType` the crosswalk does not know is
 * counted as an unknown value. The result is deduped before return.
 *
 * Format gotchas handled:
 * - coordinate key is `long` (not `lng`/`lon`)
 * - `isBlocked` is a string ("true"/"false")
 * - `description` is a string array
 * - `startTimestamp` may be null or a German-locale date string
 * - flow fields signal congestion type
 */
const AUTOBAHN_SERVICES = ["warning", "closure", "roadworks"] as const;
type AutobahnService = (typeof AUTOBAHN_SERVICES)[number];

/** The coarse type of each service's items: a warning is a hazard until its display type says more. */
const SERVICE_TYPES: Readonly<Record<AutobahnService, RoadEventType>> = {
  warning: "hazard",
  closure: "road_closure",
  roadworks: "roadworks",
};

function detectService(payload: AutobahnPayload): AutobahnService | undefined {
  for (const key of AUTOBAHN_SERVICES) {
    if (Array.isArray(payload[key])) return key;
  }
  return undefined;
}

export function parseAutobahn(
  json: string | Buffer | object,
  src: SourceDescriptor,
  service?: "warning" | "closure" | "roadworks",
): RoadEvent[] {
  // An answer names its service by the list it holds; one without any is none.
  const [resolvedService, items] = answerOf(json, "the Autobahn answer", (doc) => {
    const payload = (doc ?? {}) as AutobahnPayload;
    const named = service ?? detectService(payload);
    const list = named && payload[named];
    return Array.isArray(list) ? ([named, list] as const) : undefined;
  }) as readonly [AutobahnService, AutobahnItem[]];

  const out: RoadEvent[] = [];
  let skippedNoGeometry = 0;
  let malformed = 0;
  let unknownValues = 0;
  let localCounter = 0;

  for (const item of items) {
    try {
      const geometry = parseGeometry(item);
      if (geometry === undefined) {
        malformed++;
        continue;
      }
      if (!geometry) {
        skippedNoGeometry++;
        coreLog.debug(
          `[autobahn] skipped item with no usable geometry: ${String(item.identifier ?? item.id ?? "unknown")}`,
        );
        continue;
      }

      localCounter++;
      // A blank id names nothing, so the next one is read.
      const named = (id: unknown) => (typeof id === "string" && id.trim() !== "" ? id : undefined);
      const rawId = named(item.identifier) ?? named(item.id) ?? `autobahn-${localCounter}`;

      const isFlow = hasFlowFields(item);

      const displayType = typeof item.display_type === "string" ? item.display_type : undefined;
      const description = joinDescription(item.description);
      // The location line is more specific than the display type. A closure
      // the source types only as CLOSURE still closes just the slip road its
      // location names, as a CLOSURE_ENTRY_EXIT does: its geometry runs on
      // into the carriageway the ramp merges with or leaves, which stays open.
      // A CLOSURE_ENTRY_EXIT located on a carriageway closes that carriageway,
      // as the parts of a full closure between two junctions are typed.
      const located = locatedOn(description);
      const classified =
        displayType === "CLOSURE" && located === "slip_road"
          ? "CLOSURE_ENTRY_EXIT"
          : displayType === "CLOSURE_ENTRY_EXIT" && located === "carriageway"
            ? "CLOSURE"
            : displayType;
      const classification = autobahnClassification(
        classified,
        isFlow
          ? {
              ...(typeof item.abnormalTrafficType === "string"
                ? { abnormalTrafficType: item.abnormalTrafficType }
                : {}),
            }
          : undefined,
      );
      const trafficType =
        typeof item.abnormalTrafficType === "string" ? item.abnormalTrafficType : undefined;
      const known = isFlow
        ? trafficType === undefined ||
          Object.hasOwn(AUTOBAHN_SITUATIONS, `congestion:${trafficType}`)
        : displayType === undefined || Object.hasOwn(AUTOBAHN_SITUATIONS, displayType);
      const { type, category, isPlanned } = coarseType(
        isFlow ? "congestion" : SERVICE_TYPES[resolvedService],
      );
      let delaySeconds: number | undefined;
      if (isFlow) {
        const delayMinutes = Number(item.delayTimeValue);
        if (Number.isFinite(delayMinutes) && delayMinutes > 0) {
          delaySeconds = delayMinutes * 60;
        }
      }

      const impact =
        item.impact && typeof item.impact === "object"
          ? (item.impact as { lower?: unknown; upper?: unknown; symbols?: unknown })
          : undefined;
      const { lanes, closed, total } = laneSymbolsToLanes(impact?.symbols);
      // The lane diagram is the real lane signal (isBlocked is uniformly "false").
      const symbolRoadState: RoadEvent["roadState"] | undefined =
        total > 0 && closed > 0 ? (closed < total ? "some_lanes_closed" : "closed") : undefined;
      const roadState: RoadEvent["roadState"] =
        item.isBlocked === "true" ? "closed" : symbolRoadState;
      const lanesAffected: RoadEvent["lanesAffected"] =
        total > 0 ? { total, closed, lanes } : undefined;

      const severity = deriveSeverity({ roadState, lanesAffected });

      const title = typeof item.title === "string" ? item.title : undefined;
      const subtitle = typeof item.subtitle === "string" ? item.subtitle.trim() : undefined;
      const headline = title ?? subtitle ?? type;

      const { validFrom, validTo, schedule, unread = 0 } = extractTemporal(item, description);
      const restrictions = restrictionsFromDescription(description);

      const roads = roadsFromTitle(title);
      if (roads[0]) {
        if (typeof impact?.lower === "string") roads[0].from = impact.lower;
        if (typeof impact?.upper === "string") roads[0].to = impact.upper;
        const slipRoad = located === "slip_road" ? slipRoadOf(description) : undefined;
        if (slipRoad) roads[0].carriageway = slipRoad;
      }

      const event: RoadEvent = {
        id: `${src.id}:${rawId}`,
        source: src.id,
        sourceFormat: "autobahn",
        domain: "roads",
        kind: "event",
        situation: {
          ...(classification !== undefined ? { classification } : {}),
          ...((title ?? subtitle) ? {} : { headlineFromSource: false as const }),
        },
        type,
        subtype: displayType,
        category,
        isPlanned,
        severity,
        severitySource: "derived",
        status: "active",
        geometry,
        roads,
        ...(subtitle ? { direction: subtitle } : {}),
        roadState,
        lanesAffected,
        ...(delaySeconds != null ? { delaySeconds } : {}),
        ...(restrictions.length > 0 ? { restrictions } : {}),
        detour: detourFromRecommendation(item.routeRecommendation),
        isForecast: item.future === true,
        sourceRaw: item as Record<string, unknown>,
        headline,
        description,
        validFrom,
        validTo,
        ...(schedule && schedule.length > 0 ? { schedule } : {}),
        origin: feedOrigin(src),
        dataUpdatedAt: validFrom ?? new Date().toISOString(),
        fetchedAt: new Date().toISOString(),
        isStale: false,
      };
      unknownValues += (known ? 0 : 1) + unread;
      out.push(event);
    } catch (err) {
      malformed++;
      coreLog.warn("[autobahn] skipped malformed item:", item?.identifier ?? item?.id, err);
    }
  }

  if (skippedNoGeometry > 0) {
    coreLog.debug(`[autobahn] skipped ${skippedNoGeometry} item(s) with no usable geometry`);
    // Also counted per source so the loss shows up in GET /feeds/status.
    recordSkipped(src.id, "no_geometry", skippedNoGeometry);
  }
  recordSkipped(src.id, "malformed", malformed);
  recordSkipped(src.id, "unknown_value", unknownValues);

  return dedupeRoadEvents(out);
}
