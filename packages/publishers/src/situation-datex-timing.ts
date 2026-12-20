import { scheduleTimezoneForGeometry } from "@openconditions/core";
import {
  isoDurationToMs,
  type Schedule,
  type Validity,
  zonedWallClockToInstant,
} from "@openconditions/model";
import { type DatexRec, ownEntry } from "./situation-datex-xml.js";

/**
 * The `ValidityStatusEnum` value of a lifecycle. The kernel's `active` leaves
 * the window to decide, which is DATEX `definedByValidityTimeSpec`; DATEX
 * `active` would hold the record in force "regardless of the definition of the
 * validity time specification", even before the start or after the end it
 * exports. `planned` and `suspended` are DATEX's own.
 */
const VALIDITY_STATUS: Readonly<Partial<Record<Validity["status"], string>>> = {
  active: "definedByValidityTimeSpec",
  planned: "planned",
  suspended: "suspended",
};

/** iCal day codes and month numbers as DATEX `DayEnum` and `MonthOfYearEnum` values. */
const DAY_NAMES: Readonly<Record<string, string>> = {
  MO: "monday",
  TU: "tuesday",
  WE: "wednesday",
  TH: "thursday",
  FR: "friday",
  SA: "saturday",
  SU: "sunday",
};

const MONTH_NAMES = [
  "january",
  "february",
  "march",
  "april",
  "may",
  "june",
  "july",
  "august",
  "september",
  "october",
  "november",
  "december",
];

/** A local `HH:MM[:SS]` as an `xs:time`, else undefined. */
function timeOfDay(value: string | undefined): string | undefined {
  const m = value === undefined ? null : /^(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(value);
  return m ? `${m[1]}:${m[2]}:${m[3] ?? "00"}` : undefined;
}

/** The length from one local time of day to the next, past midnight when it ends earlier. */
function dayPeriodLength(start: string, end: string): string {
  const minutes = (t: string) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5));
  let length = minutes(end) - minutes(start);
  if (length <= 0) length += 24 * 60;
  const [h, m] = [Math.floor(length / 60), length % 60];
  return `PT${h ? `${h}H` : ""}${m ? `${m}M` : ""}`;
}

/** The local date after `date`. */
const nextDay = (date: string) =>
  new Date(Date.parse(`${date}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);

/**
 * A schedule as a DATEX `Period`, or undefined when DATEX cannot state it as
 * the reader takes it back. DATEX writes a period's times of day without a
 * zone, and the reader places them in the zone of the record's location, so a
 * schedule in any other zone cannot be stated. One window (a start and a
 * length) is its start and end instants; a daily or weekly recurrence is its
 * times of day, days and months, within its first and last day.
 */
function periodOf(s: Schedule, zone: string | null, openEnded: boolean): DatexRec | undefined {
  if (
    s.scheduleTimezone !== zone ||
    s.repeatCount !== undefined ||
    s.byMonthDay !== undefined ||
    s.exceptDate !== undefined
  )
    return undefined;
  const at = (date: string, time: string) =>
    zonedWallClockToInstant(s.scheduleTimezone, `${date}T${time}`);
  const start = timeOfDay(s.startTime);
  if (s.repeatFrequency === undefined) {
    const length = isoDurationToMs(s.duration);
    const from = s.startDate !== undefined && start ? at(s.startDate, start) : null;
    if (
      from === null ||
      !length ||
      s.endDate !== s.startDate ||
      s.endTime !== undefined ||
      s.byDay !== undefined ||
      s.byMonth !== undefined
    )
      return undefined;
    return {
      "com:startOfPeriod": from.toISOString(),
      "com:endOfPeriod": new Date(from.getTime() + length).toISOString(),
    };
  }
  // Days overlapping from a start, which the reader makes of a period that
  // only starts, in a validity that does not end: the time from then on.
  if (
    s.repeatFrequency === "P1D" &&
    s.duration === "PT25H" &&
    openEnded &&
    s.startDate !== undefined &&
    start !== undefined &&
    s.endDate === undefined &&
    s.endTime === undefined &&
    s.byDay === undefined &&
    s.byMonth === undefined
  ) {
    const from = at(s.startDate, start);
    return from === null ? undefined : { "com:startOfPeriod": from.toISOString() };
  }
  const weekly = s.repeatFrequency === "P1W";
  if ((!weekly && s.repeatFrequency !== "P1D") || weekly !== (s.byDay !== undefined))
    return undefined;
  if (start === undefined && (s.startTime ?? s.endTime ?? s.duration) !== undefined)
    return undefined;
  if (start === undefined && s.byDay === undefined && s.byMonth === undefined) return undefined;
  const end = start === undefined ? undefined : timeOfDay(s.endTime);
  // The reader takes an occurrence's length from its times of day.
  if (
    start !== undefined &&
    (end === undefined ||
      (s.duration ?? dayPeriodLength(start, end)) !== dayPeriodLength(start, end))
  )
    return undefined;
  const days = (s.byDay ?? []).map((d) => ownEntry(DAY_NAMES, d));
  const months = (s.byMonth ?? []).map((m) => MONTH_NAMES[m - 1]);
  if (days.some((d) => d === undefined) || months.some((m) => m === undefined)) return undefined;
  // The period runs from the start of its first occurrence to the end of its
  // last, so neither bound cuts an occurrence short.
  const first = s.startDate === undefined ? null : at(s.startDate, start ?? "00:00:00");
  const last =
    s.endDate === undefined
      ? null
      : start === undefined || end === undefined
        ? at(nextDay(s.endDate), "00:00:00")
        : at(end <= start ? nextDay(s.endDate) : s.endDate, end);
  if ((s.startDate !== undefined && first === null) || (s.endDate !== undefined && last === null))
    return undefined;
  return {
    ...(first ? { "com:startOfPeriod": first.toISOString() } : {}),
    ...(last ? { "com:endOfPeriod": last.toISOString() } : {}),
    ...(start !== undefined
      ? {
          "com:recurringTimePeriodOfDay": {
            "com:startTimeOfPeriod": start,
            "com:endTimeOfPeriod": end,
          },
        }
      : {}),
    ...(days.length > 0 || months.length > 0
      ? {
          "com:recurringDayWeekMonthPeriod": {
            ...(days.length > 0 ? { "com:applicableDay": days } : {}),
            ...(months.length > 0 ? { "com:applicableMonth": months } : {}),
          },
        }
      : {}),
  };
}

/**
 * DATEX requires a start; without a declared one, the record is valid from
 * `since`, its version time, the earliest moment it is known to hold.
 */
export function buildValidity(validity: Validity, since: string, geometry: unknown): DatexRec {
  const spec: DatexRec = { "com:overallStartTime": validity.start ?? since };
  if (validity.end) spec["com:overallEndTime"] = validity.end;
  const zone = scheduleTimezoneForGeometry(
    geometry as Parameters<typeof scheduleTimezoneForGeometry>[0],
  );
  const periods = (schedules: Schedule[] | undefined) =>
    (schedules ?? [])
      .map((s) => periodOf(s, zone, validity.end === undefined))
      .filter((p): p is DatexRec => p !== undefined);
  const valid = periods(validity.periods);
  const exceptions = periods(validity.exceptions);
  if (valid.length > 0) spec["com:validPeriod"] = valid;
  if (exceptions.length > 0) spec["com:exceptionPeriod"] = exceptions;
  return {
    "com:validityStatus": VALIDITY_STATUS[validity.status] ?? "definedByValidityTimeSpec",
    "com:validityTimeSpecification": spec,
  };
}

/** Whether DATEX states every period and exception of a validity at a place in `geometry`. */
export function datexStatesTiming(validity: Validity, geometry: unknown): boolean {
  const zone = scheduleTimezoneForGeometry(
    geometry as Parameters<typeof scheduleTimezoneForGeometry>[0],
  );
  return [...(validity.periods ?? []), ...(validity.exceptions ?? [])].every(
    (s) => periodOf(s, zone, validity.end === undefined) !== undefined,
  );
}
