import { xmlText } from "@openconditions/datex2";
import type { Issue, Schedule } from "@openconditions/model";
import { scheduleWindowCrossesDst } from "@openconditions/road-network";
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
const KNOWN_SCHEDULE_KEYS = new Set<string>(["everyday", ...SCHEDULE_DAYS.map(([name]) => name)]);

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
  const unsupported = (sourceText: string, sourcePath = "schedule") => ({
    present: true as const,
    issue: { code: "unsupported_schedule" as const, sourcePath, sourceText },
  });
  const rawSchedule = node["schedule"];
  if (rawSchedule === null) return unsupported("null schedule");
  if (rawSchedule === "") return unsupported("empty schedule element");
  if (!isPlainObject(rawSchedule)) return unsupported("malformed schedule");

  const keys = Object.keys(rawSchedule).filter((k) => !k.startsWith("@_"));
  if (keys.length === 0) return unsupported("empty schedule");
  for (const key of keys) {
    if (!KNOWN_SCHEDULE_KEYS.has(key)) return unsupported(key, `schedule.${key}`);
  }

  const windowsByKey = new Map<string, { win: ParsedWindow; daySet: Set<string> }>();
  const addForDays = (sourceKey: string, days: readonly string[]) => {
    const sourcePath = `schedule.${sourceKey}`;
    const strings = extractScheduleStrings(rawSchedule[sourceKey]);
    if (!strings || strings.length === 0)
      return unsupported("malformed schedule entry", sourcePath);
    for (const s of strings) {
      const trimmed = s.trim();
      if (!trimmed) return unsupported("empty schedule window", sourcePath);
      // cifsv2.xsd allows an optional trailing comma after a valid window.
      const normalized = trimmed.endsWith(",") ? trimmed.slice(0, -1) : trimmed;
      for (const part of normalized.split(",")) {
        const win = parseScheduleWindow(part);
        if (!win) return unsupported(trimmed, sourcePath);
        let entry = windowsByKey.get(win.key);
        if (!entry) {
          entry = { win, daySet: new Set<string>() };
          windowsByKey.set(win.key, entry);
        }
        for (const day of days) entry.daySet.add(day);
      }
    }
    return undefined;
  };

  if (Object.hasOwn(rawSchedule, "everyday")) {
    const error = addForDays("everyday", ALL_ICAL_DAYS);
    if (error) return error;
  }
  for (const [dayName, icalDay] of SCHEDULE_DAYS) {
    if (Object.hasOwn(rawSchedule, dayName)) {
      const error = addForDays(dayName, [icalDay]);
      if (error) return error;
    }
  }

  if (!timeZone) return unsupported("unable to resolve schedule timezone");

  const localSchedules: LocalSchedule[] = [];
  for (const { win, daySet } of windowsByKey.values()) {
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
      return unsupported(
        `${win.startTime}-${win.endTime ?? "24:00"} crosses DST transition in ${timeZone}`,
      );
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
  return { present: true, schedules: withTimezone(localSchedules, timeZone) };
}
