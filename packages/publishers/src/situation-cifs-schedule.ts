import { scheduleTimezoneForGeometry } from "@openconditions/core";
import {
  type Geometry,
  localDateInZone,
  type Schedule,
  type Validity,
  zonedWallClockToInstant,
} from "@openconditions/model";
import { scheduleWindowCrossesDst } from "@openconditions/roads";
import type { CifsSchedule } from "./situation-cifs-types.js";

const SCHEDULE_DAY_KEYS = [
  ["MO", "monday"],
  ["TU", "tuesday"],
  ["WE", "wednesday"],
  ["TH", "thursday"],
  ["FR", "friday"],
  ["SA", "saturday"],
  ["SU", "sunday"],
] as const;

const ALL_ICAL_DAYS = SCHEDULE_DAY_KEYS.map(([code]) => code);

function parseHhMmExact(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const m = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(value.trim());
  if (!m) return undefined;
  const h = Number(m[1]);
  const min = Number(m[2]);
  const sec = m[3] !== undefined ? Number(m[3]) : 0;
  if (sec !== 0 || h < 0 || h > 23 || min < 0 || min > 59) return undefined;
  return h * 60 + min;
}

function parseDurationMinutes(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const m = /^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/.exec(value.trim());
  if (!m) return undefined;
  const days = m[1] ? Number(m[1]) : 0;
  const hours = m[2] ? Number(m[2]) : 0;
  const minutes = m[3] ? Number(m[3]) : 0;
  const seconds = m[4] ? Number(m[4]) : 0;
  if (seconds !== 0) return undefined;
  const total = days * 1440 + hours * 60 + minutes;
  return total > 0 ? total : undefined;
}

function fmtHhMm(totalMinutes: number): string {
  const h = Math.floor(totalMinutes / 60);
  const m = totalMinutes % 60;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
}

/**
 * Converts a model {@link Validity}'s recurring `periods` into a CIFS
 * `<schedule>`, or returns `"unsupported"` when the recurrence cannot be
 * represented faithfully without widening, DST drift, or timezone mismatch.
 */
export function cifsScheduleOf(
  validity: Validity,
  geometry: Geometry | null | undefined,
): CifsSchedule | undefined | "unsupported" {
  if (validity.exceptions?.length) return "unsupported";
  const periods = validity.periods;
  if (!periods || periods.length === 0) return undefined;

  const geoTz = scheduleTimezoneForGeometry(geometry);
  if (!geoTz) return "unsupported";

  const overallStartDate =
    validity.start !== undefined && Number.isFinite(Date.parse(validity.start))
      ? localDateInZone(new Date(validity.start), geoTz)
      : undefined;
  const overallEndDate =
    validity.end !== undefined && Number.isFinite(Date.parse(validity.end))
      ? localDateInZone(new Date(validity.end), geoTz)
      : undefined;

  const byDay = new Map<string, Set<string>>();
  for (const code of ALL_ICAL_DAYS) byDay.set(code, new Set());

  for (const s of periods as Schedule[]) {
    if (s.scheduleTimezone !== geoTz) return "unsupported";
    if (
      s.exceptDate?.length ||
      s.byMonth?.length ||
      s.byMonthDay?.length ||
      s.repeatCount !== undefined
    ) {
      return "unsupported";
    }
    if (
      s.repeatFrequency !== undefined &&
      s.repeatFrequency !== "P1D" &&
      s.repeatFrequency !== "P1W"
    ) {
      return "unsupported";
    }
    // Reject sub-period date bounds narrower than the overall validity dates.
    if (
      s.startDate !== undefined &&
      (overallStartDate === undefined || s.startDate > overallStartDate)
    ) {
      return "unsupported";
    }
    if (s.endDate !== undefined && (overallEndDate === undefined || s.endDate < overallEndDate)) {
      return "unsupported";
    }

    const startMins = parseHhMmExact(s.startTime);
    if (startMins === undefined) return "unsupported";

    const durMins = s.duration !== undefined ? parseDurationMinutes(s.duration) : undefined;
    if (s.duration !== undefined && durMins === undefined) return "unsupported";

    const endTimeMins = s.endTime !== undefined ? parseHhMmExact(s.endTime) : undefined;
    if (s.endTime !== undefined && endTimeMins === undefined) return "unsupported";

    let endMins: number;
    if (durMins !== undefined) {
      // `duration` is authoritative in OpenConditions' Schedule contract.
      endMins = startMins + durMins;
      if (endTimeMins !== undefined && endTimeMins !== endMins) return "unsupported";
    } else if (endTimeMins !== undefined) {
      endMins = endTimeMins;
    } else {
      return "unsupported";
    }

    // Reject overnight, equal-endpoint, or >= 24:00 windows that CIFS cannot express cleanly.
    if (endMins <= startMins || endMins >= 24 * 60) return "unsupported";

    const days = s.byDay && s.byDay.length > 0 ? s.byDay : ALL_ICAL_DAYS;
    // Reject windows that cross a DST transition where fixed duration diverges from wall-clock endpoints.
    if (scheduleWindowCrossesDst(geoTz, startMins, endMins, days, validity.start, validity.end)) {
      return "unsupported";
    }

    const windowText = `${fmtHhMm(startMins)}-${fmtHhMm(endMins)}`;
    for (const d of days) {
      const bucket = byDay.get(d);
      if (!bucket) return "unsupported";
      bucket.add(windowText);
    }
  }

  const dayStrings = SCHEDULE_DAY_KEYS.map(([code, key]) => {
    const bucket = byDay.get(code);
    const entries = bucket ? [...bucket].sort() : [];
    return [key, entries.length > 0 ? entries.join(",") : undefined] as const;
  });

  const nonEmpty = dayStrings.filter(([, text]) => text !== undefined);
  if (nonEmpty.length === 0) return "unsupported";

  const first = dayStrings[0]?.[1];
  if (first !== undefined && dayStrings.every(([, text]) => text === first)) {
    return { everyday: first };
  }

  // Emit strictly in cifsv2.xsd <xs:sequence> order: monday..sunday.
  const out: CifsSchedule = {};
  for (const [key, text] of dayStrings) {
    if (text !== undefined) out[key] = text;
  }
  return out;
}

function addLocalDays(dateStr: string, delta: number): string {
  const d = new Date(`${dateStr}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + delta);
  return d.toISOString().slice(0, 10);
}

function mondayZeroDay(dateStr: string): number {
  const utcDay = new Date(`${dateStr}T00:00:00Z`).getUTCDay();
  return (utcDay + 6) % 7;
}

function parseScheduleMinutes(text: string): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  for (const part of text.split(",")) {
    const m = /^(\d{2}):(\d{2})-(\d{2}):(\d{2})$/.exec(part.trim());
    if (!m) continue;
    out.push([Number(m[1]) * 60 + Number(m[2]), Number(m[3]) * 60 + Number(m[4])]);
  }
  return out;
}

function scheduleByDayIntervals(
  schedule: CifsSchedule | undefined,
): Array<Array<[number, number]>> {
  if (!schedule) {
    return Array.from({ length: 7 }, () => [[0, 24 * 60]]);
  }
  if (schedule.everyday !== undefined) {
    const wins = parseScheduleMinutes(schedule.everyday);
    return Array.from({ length: 7 }, () => wins);
  }
  return SCHEDULE_DAY_KEYS.map(([, key]) => {
    const text = schedule[key];
    return text !== undefined ? parseScheduleMinutes(text) : [];
  });
}

export function effectiveWindowsOverlap(
  aValidity: Validity,
  aSchedule: CifsSchedule | undefined,
  aTz: string | undefined,
  bValidity: Validity,
  bSchedule: CifsSchedule | undefined,
  bTz: string | undefined,
): boolean {
  const aStart = aValidity.start !== undefined ? Date.parse(aValidity.start) : -Infinity;
  const aEnd = aValidity.end !== undefined ? Date.parse(aValidity.end) : Infinity;
  const bStart = bValidity.start !== undefined ? Date.parse(bValidity.start) : -Infinity;
  const bEnd = bValidity.end !== undefined ? Date.parse(bValidity.end) : Infinity;
  const overlapStart = Math.max(aStart, bStart);
  const overlapEnd = Math.min(aEnd, bEnd);
  if (!(overlapStart < overlapEnd)) return false;
  if (!aSchedule && !bSchedule) return true;

  const aDays = scheduleByDayIntervals(aSchedule);
  const bDays = scheduleByDayIntervals(bSchedule);
  const tz = aTz ?? bTz;
  // When the shared outer validity spans at most 14 days, intersect actual
  // localized occurrences clipped to [overlapStart, overlapEnd) so two weekly
  // schedules whose outer bounds overlap only on non-matching weekdays are not
  // falsely flagged as conflicting.
  if (
    tz !== undefined &&
    Number.isFinite(overlapStart) &&
    Number.isFinite(overlapEnd) &&
    overlapEnd - overlapStart <= 14 * 86_400_000
  ) {
    const firstDay = addLocalDays(localDateInZone(new Date(overlapStart), tz), -1);
    const lastDay = localDateInZone(new Date(overlapEnd - 1), tz);
    const occurrencesFor = (days: Array<Array<[number, number]>>): Array<[number, number]> => {
      const out: Array<[number, number]> = [];
      for (let day = firstDay; day <= lastDay; day = addLocalDays(day, 1)) {
        const dow = mondayZeroDay(day);
        for (const [s, e] of days[dow] ?? []) {
          const startWall = `${fmtHhMm(s)}:00`;
          const endDay = e >= 24 * 60 ? addLocalDays(day, 1) : day;
          const endWall = e >= 24 * 60 ? "00:00:00" : `${fmtHhMm(e)}:00`;
          const t0 = zonedWallClockToInstant(tz, `${day}T${startWall}`)?.getTime();
          const t1 = zonedWallClockToInstant(tz, `${endDay}T${endWall}`)?.getTime();
          if (t0 === undefined || t1 === undefined) return [[overlapStart, overlapEnd]];
          const c0 = Math.max(t0, overlapStart);
          const c1 = Math.min(t1, overlapEnd);
          if (c0 < c1) out.push([c0, c1]);
        }
      }
      return out;
    };
    const aOcc = occurrencesFor(aDays);
    const bOcc = occurrencesFor(bDays);
    for (const [as, ae] of aOcc) {
      for (const [bs, be] of bOcc) {
        if (as < be && bs < ae) return true;
      }
    }
    return false;
  }

  for (let d = 0; d < 7; d++) {
    for (const [as, ae] of aDays[d] ?? []) {
      for (const [bs, be] of bDays[d] ?? []) {
        if (as < be && bs < ae) return true;
      }
    }
  }
  return false;
}
