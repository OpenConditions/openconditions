import { xmlText } from "@openconditions/datex2";
import {
  type Issue,
  localDateInZone,
  localTimeInZone,
  type Schedule,
  zonedWallClockToInstant,
} from "@openconditions/model";
import { isPlainObject, type PlainObject } from "./cifs-fields.js";
import { buildLocalSchedule, type LocalSchedule, withTimezone } from "./schedule.js";

const SCHEDULE_DAYS = [
  ["monday", "MO"],
  ["tuesday", "TU"],
  ["wednesday", "WE"],
  ["thursday", "TH"],
  ["friday", "FR"],
  ["saturday", "SA"],
  ["sunday", "SU"],
] as const;

const ALL_ICAL_DAYS = ["MO", "TU", "WE", "TH", "FR", "SA", "SU"] as const;
const ICAL_BY_UTC_DAY = ["SU", "MO", "TU", "WE", "TH", "FR", "SA"] as const;
const KNOWN_SCHEDULE_KEYS = new Set<string>(["everyday", ...SCHEDULE_DAYS.map(([name]) => name)]);
const DAY_MS = 86_400_000;

function addLocalDays(date: string, delta: number): string {
  return new Date(Date.parse(`${date}T00:00:00Z`) + delta * DAY_MS).toISOString().slice(0, 10);
}

function fmtHhMm(totalMinutes: number): string {
  const h = Math.floor(totalMinutes / 60);
  const m = totalMinutes % 60;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
}

const DST_TRANSITION_DAYS_CACHE = new Map<string, string[]>();

function localMidnightInstant(tz: string, date: string): number | null {
  return zonedWallClockToInstant(tz, `${date}T00:00:00`)?.getTime() ?? null;
}

function utcOffsetMinutesAt(tz: string, date: string): number | null {
  const t = localMidnightInstant(tz, date);
  if (t === null) return null;
  const naive = Date.parse(`${date}T00:00:00Z`);
  return Math.round((naive - t) / 60_000);
}

/**
 * Local calendar dates in `year` on which `tz` changes UTC offset (DST spring/
 * autumn transitions). Cached per `(tz, year)`.
 */
function dstTransitionDays(tz: string, year: number): string[] {
  const cacheKey = `${tz}|${year}`;
  const cached = DST_TRANSITION_DAYS_CACHE.get(cacheKey);
  if (cached !== undefined) return cached;

  const days: string[] = [];
  for (let month = 1; month <= 12; month++) {
    const start = `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-01`;
    const nextYear = month === 12 ? year + 1 : year;
    const nextMonth = month === 12 ? 1 : month + 1;
    const end = `${String(nextYear).padStart(4, "0")}-${String(nextMonth).padStart(2, "0")}-01`;
    const oStart = utcOffsetMinutesAt(tz, start);
    const oEnd = utcOffsetMinutesAt(tz, end);
    if (oStart === null || oEnd === null || oStart === oEnd) continue;

    // Binary search for the transition day inside [start, end).
    let lo = 0;
    let hi = Math.round(
      (Date.parse(`${end}T00:00:00Z`) - Date.parse(`${start}T00:00:00Z`)) / DAY_MS,
    );
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      const oMid = utcOffsetMinutesAt(tz, addLocalDays(start, mid));
      if (oMid === oStart) lo = mid;
      else hi = mid;
    }
    days.push(addLocalDays(start, lo));
  }
  DST_TRANSITION_DAYS_CACHE.set(cacheKey, days);
  return days;
}

function isAmbiguousLocalInstant(tz: string, instantMs: number): boolean {
  const wall = localTimeInZone(new Date(instantMs), tz);
  const date = localDateInZone(new Date(instantMs), tz);
  for (const delta of [-3_600_000, 3_600_000, -1_800_000, 1_800_000]) {
    const probe = new Date(instantMs + delta);
    if (localDateInZone(probe, tz) === date && localTimeInZone(probe, tz) === wall) {
      return true;
    }
  }
  return false;
}

/**
 * Whether a recurring local wall-clock window `[startMins, endMins)` on `days`
 * crosses, starts inside, or ends inside a DST transition in `tz` within
 * `[validStartIso, validEndIso]` (or across a representative year when either
 * bound is absent). Fixed-duration `Schedule` evaluation cannot match wall-
 * clock endpoints across such a transition without drifting by an hour.
 */
export function scheduleWindowCrossesDst(
  tz: string,
  startMins: number,
  endMins: number,
  days: readonly string[],
  validStartIso?: string,
  validEndIso?: string,
): boolean {
  const daySet = new Set(days);
  const startMs = validStartIso !== undefined ? Date.parse(validStartIso) : Number.NaN;
  const endMs = validEndIso !== undefined ? Date.parse(validEndIso) : Number.NaN;
  const hasStart = Number.isFinite(startMs);
  const hasEnd = Number.isFinite(endMs);

  if (hasStart && hasEnd && startMs >= endMs) return false;

  const startDate = hasStart ? localDateInZone(new Date(startMs), tz) : undefined;
  const endDate = hasEnd ? localDateInZone(new Date(endMs), tz) : undefined;

  const overnight = endMins <= startMins;
  const nominalMins = overnight ? 24 * 60 - startMins + endMins : endMins - startMins;
  const startWall = `${fmtHhMm(startMins)}:00`;
  const endWall = endMins < 24 * 60 ? `${fmtHhMm(endMins)}:00` : "00:00:00";

  let baseYear: number;
  let lastYear: number;
  if (startDate !== undefined && endDate !== undefined) {
    baseYear = Number(startDate.slice(0, 4)) - (overnight ? 1 : 0);
    lastYear = Math.min(Number(endDate.slice(0, 4)), baseYear + 7);
  } else if (startDate !== undefined) {
    baseYear = Number(startDate.slice(0, 4)) - (overnight ? 1 : 0);
    lastYear = baseYear + 6;
  } else if (endDate !== undefined) {
    lastYear = Number(endDate.slice(0, 4));
    baseYear = lastYear - 6;
  } else {
    baseYear = 2026;
    lastYear = 2032;
  }

  for (let year = baseYear; year <= lastYear; year++) {
    for (const transDay of dstTransitionDays(tz, year)) {
      const candidates = overnight ? [addLocalDays(transDay, -1), transDay] : [transDay];
      for (const occDay of candidates) {
        const dow = ICAL_BY_UTC_DAY[new Date(`${occDay}T00:00:00Z`).getUTCDay()];
        if (dow === undefined || !daySet.has(dow)) continue;

        const tStart = zonedWallClockToInstant(tz, `${occDay}T${startWall}`);
        const endOccDay = overnight || endMins === 24 * 60 ? addLocalDays(occDay, 1) : occDay;
        const tEnd = zonedWallClockToInstant(tz, `${endOccDay}T${endWall}`);
        if (tStart === null || tEnd === null) {
          if (startDate !== undefined && endOccDay < startDate) continue;
          if (endDate !== undefined && occDay > endDate) continue;
          return true;
        }

        // Check overlap against actual [startMs, endMs) instants so overnight
        // occurrences starting the evening before validStartIso are included.
        const effEndMs = Math.max(tEnd.getTime(), tStart.getTime() + nominalMins * 60_000);
        if (hasStart && effEndMs <= startMs) continue;
        if (hasEnd && tStart.getTime() >= endMs) continue;

        // Spring-forward gap: wall clock shifted past the non-existent hour.
        if (localTimeInZone(tStart, tz) !== startWall) return true;
        if (localTimeInZone(tEnd, tz) !== endWall) return true;

        // Elapsed duration diverges from nominal wall-clock span across DST.
        if (Math.round((tEnd.getTime() - tStart.getTime()) / 60_000) !== nominalMins) return true;

        // Autumn fold: start or end falls on a repeated local hour.
        if (isAmbiguousLocalInstant(tz, tStart.getTime())) return true;
        if (isAmbiguousLocalInstant(tz, tEnd.getTime())) return true;
      }
    }
  }
  return false;
}

interface ParsedWindow {
  key: string;
  startMins: number;
  endMins: number;
  startTime: string;
  endTime?: string;
  duration: string;
}

function isoDurationMinutes(totalMinutes: number): string {
  const h = Math.floor(totalMinutes / 60);
  const m = totalMinutes % 60;
  return `PT${h ? `${h}H` : ""}${m ? `${m}M` : ""}`;
}

function parseScheduleWindow(segment: string): ParsedWindow | undefined {
  const match = /^(\d{1,2}):(\d{2})-(\d{1,2}):(\d{2})$/.exec(segment.trim());
  if (!match) return undefined;
  const sh = Number(match[1]);
  const sm = Number(match[2]);
  const eh = Number(match[3]);
  const em = Number(match[4]);
  if (sh < 0 || sh > 23 || sm < 0 || sm > 59) return undefined;
  if (!((eh >= 0 && eh <= 23 && em >= 0 && em <= 59) || (eh === 24 && em === 0))) {
    return undefined;
  }
  const startMins = sh * 60 + sm;
  const endMins = eh * 60 + em;
  // Equal endpoints (e.g. 09:00-09:00) are ambiguous/malformed rather than 24h.
  if (startMins === endMins) return undefined;
  const span = endMins > startMins ? endMins - startMins : 24 * 60 - startMins + endMins;
  const startTime = `${String(sh).padStart(2, "0")}:${String(sm).padStart(2, "0")}`;
  const endTime =
    eh === 24 ? undefined : `${String(eh).padStart(2, "0")}:${String(em).padStart(2, "0")}`;
  return {
    key: `${startTime}|${endTime ?? "24:00"}|${span}`,
    startMins,
    endMins,
    startTime,
    ...(endTime !== undefined ? { endTime } : {}),
    duration: isoDurationMinutes(span),
  };
}

function extractScheduleStrings(value: unknown): string[] | undefined {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) {
    const out: string[] = [];
    for (const entry of value) {
      const textValue = typeof entry === "string" ? entry : xmlText(entry);
      if (textValue === undefined) return undefined;
      out.push(textValue);
    }
    return out;
  }
  const textValue = xmlText(value);
  return textValue !== undefined ? [textValue] : undefined;
}

export function parseSchedule(
  node: PlainObject,
  timeZone: string | null,
  validFrom?: string,
  validTo?: string,
): { present: false } | { present: true; schedules?: Schedule[]; issue?: Issue } {
  if (!Object.hasOwn(node, "schedule") || node["schedule"] === undefined) return { present: false };
  const rawSchedule = node["schedule"];
  if (rawSchedule === null) {
    return {
      present: true,
      issue: {
        code: "unsupported_schedule",
        sourcePath: "schedule",
        sourceText: "null schedule",
      },
    };
  }
  if (rawSchedule === "") {
    return {
      present: true,
      issue: {
        code: "unsupported_schedule",
        sourcePath: "schedule",
        sourceText: "empty schedule element",
      },
    };
  }
  if (!isPlainObject(rawSchedule)) {
    return {
      present: true,
      issue: {
        code: "unsupported_schedule",
        sourcePath: "schedule",
        sourceText: "malformed schedule",
      },
    };
  }

  const keys = Object.keys(rawSchedule).filter((k) => !k.startsWith("@_"));
  if (keys.length === 0) {
    return {
      present: true,
      issue: {
        code: "unsupported_schedule",
        sourcePath: "schedule",
        sourceText: "empty schedule",
      },
    };
  }
  for (const key of keys) {
    if (!KNOWN_SCHEDULE_KEYS.has(key)) {
      return {
        present: true,
        issue: {
          code: "unsupported_schedule",
          sourcePath: `schedule.${key}`,
          sourceText: key,
        },
      };
    }
  }

  const windowsByKey = new Map<string, ParsedWindow>();
  const daysByWindow = new Map<string, Set<string>>();

  const addForDays = (
    rawValue: unknown,
    days: readonly string[],
    sourceKey: string,
  ): Issue | undefined => {
    const strings = extractScheduleStrings(rawValue);
    if (!strings || strings.length === 0) {
      return {
        code: "unsupported_schedule",
        sourcePath: `schedule.${sourceKey}`,
        sourceText: "malformed schedule entry",
      };
    }
    for (const s of strings) {
      const trimmed = s.trim();
      if (!trimmed) {
        return {
          code: "unsupported_schedule",
          sourcePath: `schedule.${sourceKey}`,
          sourceText: "empty schedule window",
        };
      }
      // cifsv2.xsd pattern allows an optional trailing comma after a valid window.
      const normalized = trimmed.endsWith(",") ? trimmed.slice(0, -1) : trimmed;
      const parts = normalized.split(",");
      if (parts.length === 0) {
        return {
          code: "unsupported_schedule",
          sourcePath: `schedule.${sourceKey}`,
          sourceText: trimmed,
        };
      }
      for (const part of parts) {
        const parsed = parseScheduleWindow(part);
        if (!parsed) {
          return {
            code: "unsupported_schedule",
            sourcePath: `schedule.${sourceKey}`,
            sourceText: trimmed,
          };
        }
        windowsByKey.set(parsed.key, parsed);
        let set = daysByWindow.get(parsed.key);
        if (!set) {
          set = new Set<string>();
          daysByWindow.set(parsed.key, set);
        }
        for (const day of days) set.add(day);
      }
    }
    return undefined;
  };

  if (Object.hasOwn(rawSchedule, "everyday")) {
    const issue = addForDays(rawSchedule["everyday"], ALL_ICAL_DAYS, "everyday");
    if (issue) return { present: true, issue };
  }
  for (const [dayName, icalDay] of SCHEDULE_DAYS) {
    if (Object.hasOwn(rawSchedule, dayName)) {
      const issue = addForDays(rawSchedule[dayName], [icalDay], dayName);
      if (issue) return { present: true, issue };
    }
  }

  if (windowsByKey.size === 0) {
    return {
      present: true,
      issue: {
        code: "unsupported_schedule",
        sourcePath: "schedule",
        sourceText: "empty schedule",
      },
    };
  }
  if (!timeZone) {
    return {
      present: true,
      issue: {
        code: "unsupported_schedule",
        sourcePath: "schedule",
        sourceText: "unable to resolve schedule timezone",
      },
    };
  }

  const localSchedules: LocalSchedule[] = [];
  for (const [key, win] of windowsByKey) {
    const daySet = daysByWindow.get(key);
    if (!daySet) continue;
    const orderedDays = ALL_ICAL_DAYS.filter((d) => daySet.has(d));
    // A wall-clock schedule crossing a DST transition cannot be faithfully
    // evaluated via fixed elapsed duration without drifting by an hour.
    if (
      scheduleWindowCrossesDst(
        timeZone,
        win.startMins,
        win.endMins,
        orderedDays,
        validFrom,
        validTo,
      )
    ) {
      return {
        present: true,
        issue: {
          code: "unsupported_schedule",
          sourcePath: "schedule",
          sourceText: `${win.startTime}-${win.endTime ?? "24:00"} crosses DST transition in ${timeZone}`,
        },
      };
    }
    const allDays = orderedDays.length === ALL_ICAL_DAYS.length;
    const built = buildLocalSchedule({
      startTime: win.startTime,
      ...(win.endTime !== undefined ? { endTime: win.endTime } : {}),
      ...(!allDays ? { byDay: orderedDays } : {}),
    });
    // Keep exact duration (including 24h windows where endTime is omitted).
    built.duration = win.duration;
    localSchedules.push(built);
  }
  const stamped = withTimezone(localSchedules, timeZone);
  if (!stamped) {
    return {
      present: true,
      issue: {
        code: "unsupported_schedule",
        sourcePath: "schedule",
        sourceText: "unable to stamp schedule timezone",
      },
    };
  }
  return { present: true, schedules: stamped };
}
