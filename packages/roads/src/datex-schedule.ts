import { scheduleTimezoneForGeometry } from "@openconditions/core";
import {
  getXmlChildren,
  getXmlChildText,
  stripXmlNamespace,
  type XmlObject,
  xmlNodeToArray,
} from "@openconditions/datex2";
import type { Issue, Schedule } from "@openconditions/model";
import { DATEX2_V2, DATEX2_V3 } from "@openconditions/model-roads";
import type { Geometry } from "geojson";
import { zonedPeriods } from "./datex-periods.js";
import { standardValues, text } from "./datex-xml.js";
import { buildLocalSchedule, type LocalSchedule } from "./schedule.js";
import { entryOf } from "./situation/location.js";

export const DAYS = standardValues(DATEX2_V3.days, DATEX2_V2.days);
export const MONTHS = standardValues(DATEX2_V3.months, DATEX2_V2.months);

/** `DayEnum` as iCal day codes. */
const ICAL_DAY: Readonly<Record<string, string>> = {
  monday: "MO",
  tuesday: "TU",
  wednesday: "WE",
  thursday: "TH",
  friday: "FR",
  saturday: "SA",
  sunday: "SU",
};

/** `MonthOfYearEnum` as month numbers. */
const MONTH: Readonly<Record<string, number>> = Object.fromEntries(
  DATEX2_V2.months.map((month, i) => [month, i + 1]),
);

/**
 * The overall end a record states and has overrun: DATEX `overrunning` says
 * the activity "is still in progress, overrunning its planned duration", so an
 * end at or before the record's version time no longer bounds it and is kept
 * as the estimate it was. A later end is the current plan and stays the end.
 */
function overrunEndOf(
  validity: XmlObject,
  end: string | undefined,
  asOf: string | null,
): string | undefined {
  if (getXmlChildText(validity, "overrunning") !== "true" || end === undefined || asOf === null) {
    return undefined;
  }
  const endMs = Date.parse(end);
  return Number.isFinite(endMs) && endMs <= Date.parse(asOf) ? end : undefined;
}

/**
 * One DATEX `Period` as schedules: within its `startOfPeriod`/`endOfPeriod`,
 * on the days and months each `recurringDayWeekMonthPeriod` names, during each
 * `recurringTimePeriodOfDay`. Several days-of-week groups or times of day are
 * alternatives, so the period is one schedule per pairing. A group naming any
 * day or month outside the enumeration (or none it can read) is reported:
 * kept without it, the group would apply on fewer days than the source
 * says, or on every day.
 */
function periodSchedules(period: XmlObject, unsupported: Set<string>): LocalSchedule[] {
  const times = getXmlChildren(period, "recurringTimePeriodOfDay").map((tod) => ({
    startTime: getXmlChildText(tod, "startTimeOfPeriod"),
    endTime: getXmlChildText(tod, "endTimeOfPeriod"),
  }));
  const calendars = getXmlChildren(period, "recurringDayWeekMonthPeriod").map((group) => {
    const declared = (name: string) => xmlNodeToArray(group[name]).map(text);
    if (declared("applicableWeek").length > 0) unsupported.add("applicableWeek");
    const days = declared("applicableDay");
    const months = declared("applicableMonth");
    const byDay = days.flatMap((d) => entryOf(ICAL_DAY, d) ?? []);
    const byMonth = months.flatMap((m) => entryOf(MONTH, m) ?? []);
    if (byDay.length < days.length || byMonth.length < months.length) {
      unsupported.add("recurringDayWeekMonthPeriod");
    }
    return {
      ...(byDay.length > 0 ? { byDay } : {}),
      ...(byMonth.length > 0 ? { byMonth } : {}),
    };
  });
  const startDate = getXmlChildText(period, "startOfPeriod");
  const endDate = getXmlChildText(period, "endOfPeriod");
  const out: LocalSchedule[] = [];
  for (const time of times.length > 0 ? times : [{}]) {
    for (const calendar of calendars.length > 0 ? calendars : [{}]) {
      const win = buildLocalSchedule({ startDate, endDate, ...time, ...calendar });
      // A period with neither a date range, a time of day nor a calendar says nothing.
      if (win.startDate || win.endDate || win.startTime || win.byDay || win.byMonth) {
        out.push(win);
      }
    }
  }
  return out;
}

/** The time specification's members the schedule reading consumes. */
const SUPPORTED_TIME_SPEC_CHILDREN = new Set([
  "overallStartTime",
  "overallEndTime",
  "overallBidirectionalReference",
  "validPeriod",
  "exceptionPeriod",
]);
const SUPPORTED_PERIOD_CHILDREN = new Set([
  "startOfPeriod",
  "endOfPeriod",
  "periodName",
  "recurringTimePeriodOfDay",
  "recurringDayWeekMonthPeriod",
]);

/**
 * A DATEX `validityTimeSpecification` as schedules: its `validPeriod`s, in
 * which the record applies, and its `exceptionPeriod`s, in which it does not.
 * The overall start and end stay on validFrom/validTo. `unsupported` names
 * the members the schedules cannot carry (special days and public holidays,
 * weeks of the month, extensions): each changes when the record applies, so
 * the rest must not stand for the whole rule.
 */
function timeSpecOf(timeSpec: XmlObject | undefined): {
  periods?: LocalSchedule[];
  exceptions?: LocalSchedule[];
  unsupported: string[];
} {
  if (!timeSpec) return { unsupported: [] };
  const unsupported = new Set<string>();
  for (const key of Object.keys(timeSpec)) {
    if (key.startsWith("@_")) continue;
    const name = stripXmlNamespace(key);
    if (!SUPPORTED_TIME_SPEC_CHILDREN.has(name)) unsupported.add(name);
  }
  const read = (name: string) =>
    getXmlChildren(timeSpec, name).flatMap((period) => {
      for (const key of Object.keys(period)) {
        if (key.startsWith("@_")) continue;
        const member = stripXmlNamespace(key);
        if (!SUPPORTED_PERIOD_CHILDREN.has(member)) unsupported.add(member);
      }
      return periodSchedules(period, unsupported);
    });
  const periods = read("validPeriod");
  const exceptions = read("exceptionPeriod");
  return {
    ...(periods.length > 0 ? { periods } : {}),
    ...(exceptions.length > 0 ? { exceptions } : {}),
    unsupported: [...unsupported],
  };
}

/**
 * The restriction contract's recurrences: `validPeriod`s that genuinely
 * repeat, by a time of day or a calendar, as opposed to one that merely
 * restates the overall window, which the overall start and end already say.
 * The contract has no place for exception periods, so they stay unsupported.
 */
function restrictionScheduleOf(
  timeSpec: XmlObject | undefined,
  geometry: Geometry | null,
): { schedule?: Schedule[]; inexact: boolean } {
  if (!timeSpec) return { inexact: false };
  const recurring = getXmlChildren(timeSpec, "validPeriod").some(
    (period) =>
      getXmlChildren(period, "recurringTimePeriodOfDay").length > 0 ||
      getXmlChildren(period, "recurringDayWeekMonthPeriod").length > 0,
  );
  if (!recurring || !geometry) return { inexact: false };
  const timezone = scheduleTimezoneForGeometry(geometry);
  if (!timezone) return { inexact: false };
  const { schedules, inexact } = zonedPeriods(timeSpecOf(timeSpec).periods, timezone, {
    start: text(timeSpec["overallStartTime"]),
    end: text(timeSpec["overallEndTime"]),
  });
  return { ...(schedules ? { schedule: schedules } : {}), inexact };
}

export interface DatexResolvedSchedules {
  periods?: Schedule[];
  exceptions?: Schedule[];
  scheduleIssues: Issue[];
  droppedScheduleFields: string[];
  restrictionSchedule?: Schedule[];
  rawStart?: string;
  rawEnd?: string;
  overrunEnd?: string;
}

export function resolveDatexSchedules(
  validity: XmlObject,
  timeSpec: XmlObject | undefined,
  geometry: Geometry | null,
  asOf: string | null,
): DatexResolvedSchedules {
  const calendar = timeSpecOf(timeSpec);
  const timeZone = geometry ? scheduleTimezoneForGeometry(geometry) : null;
  const rawStart = text(timeSpec?.["overallStartTime"]);
  const rawEnd = text(timeSpec?.["overallEndTime"]);
  const overall = { start: rawStart, end: rawEnd };
  const periods = zonedPeriods(calendar.periods, timeZone, overall);
  const exceptions = zonedPeriods(calendar.exceptions, timeZone, overall);
  const scheduleIssues: Issue[] =
    periods.inexact || exceptions.inexact
      ? [
          {
            code: "unsupported_schedule",
            sourcePath: "situationRecord.validity.validityTimeSpecification",
            sourceTokens:
              periods.subsecondBound || exceptions.subsecondBound
                ? { subsecondBound: true }
                : { boundWithinOccurrence: true },
          },
        ]
      : calendar.unsupported.length > 0
        ? [
            {
              code: "unsupported_schedule",
              sourcePath: "situationRecord.validity.validityTimeSpecification",
              sourceTokens: { unsupportedFields: calendar.unsupported },
            },
          ]
        : (calendar.periods || calendar.exceptions) && !timeZone
          ? [
              {
                // Local recurrences cannot be placed in time without the
                // zone of where they apply.
                code: "unsupported_schedule",
                sourcePath: "situationRecord.validity.validityTimeSpecification",
                sourceTokens: { unresolvedTimeZone: true },
              },
            ]
          : [];
  // The restriction contract has no place for exception periods.
  const droppedScheduleFields = [
    ...calendar.unsupported,
    ...(getXmlChildren(timeSpec, "exceptionPeriod").length > 0 ? ["exceptionPeriod"] : []),
  ];
  const restriction = restrictionScheduleOf(timeSpec, geometry);
  if (restriction.inexact) droppedScheduleFields.push("validPeriod");
  const overrunEnd = overrunEndOf(validity, rawEnd, asOf);
  return {
    ...(periods.schedules !== undefined ? { periods: periods.schedules } : {}),
    ...(exceptions.schedules !== undefined ? { exceptions: exceptions.schedules } : {}),
    scheduleIssues,
    droppedScheduleFields,
    ...(restriction.schedule !== undefined ? { restrictionSchedule: restriction.schedule } : {}),
    ...(rawStart !== undefined ? { rawStart } : {}),
    ...(rawEnd !== undefined ? { rawEnd } : {}),
    ...(overrunEnd !== undefined ? { overrunEnd } : {}),
  };
}
