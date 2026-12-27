import { describe, expect, it } from "vitest";
import { parseSchedule } from "../cifs-schedule.js";
import { resolveDatexSchedules } from "../datex-schedule.js";

describe("CIFS schedule diagnostics", () => {
  it.each([
    [null, "schedule", "null schedule"],
    ["", "schedule", "empty schedule element"],
    [[], "schedule", "malformed schedule"],
    [{}, "schedule", "empty schedule"],
    [{ holiday: "09:00-11:00" }, "schedule.holiday", "holiday"],
    [{ monday: [] }, "schedule.monday", "malformed schedule entry"],
    [{ monday: "  " }, "schedule.monday", "empty schedule window"],
    [{ monday: "," }, "schedule.monday", ","],
    [{ monday: "09:00-11:00,," }, "schedule.monday", "09:00-11:00,,"],
  ] as const)("retains the path and source for %j", (schedule, sourcePath, sourceText) => {
    expect(parseSchedule({ schedule }, "UTC")).toEqual({
      present: true,
      issue: { code: "unsupported_schedule", sourcePath, sourceText },
    });
  });
  it("accepts one trailing comma and preserves the ordered days of a shared window", () => {
    expect(
      parseSchedule({ schedule: { friday: "09:00-11:00,", monday: "9:00-11:00" } }, "UTC"),
    ).toMatchObject({
      present: true,
      schedules: [{ byDay: ["MO", "FR"], duration: "PT2H", scheduleTimezone: "UTC" }],
    });
  });
});

describe("DATEX restriction schedules", () => {
  const validPeriod = { recurringDayWeekMonthPeriod: { applicableDay: "monday" } };
  const geometry = { type: "Point" as const, coordinates: [4.89, 52.37] };
  it("keeps the recurrence independently mutable and reports exceptions separately", () => {
    const result = resolveDatexSchedules(
      {},
      { validPeriod, exceptionPeriod: { startOfPeriod: "2026-09-18T10:00:00Z" } },
      geometry,
      null,
    );
    expect(result.droppedScheduleFields).toEqual(["exceptionPeriod"]);
    expect(result.restrictionSchedule).toMatchObject([{ byDay: ["MO"] }]);
    result.restrictionSchedule![0]!.byDay!.push("TU");
    expect(result.periods?.[0]?.byDay).toEqual(["MO"]);
  });
  it("never turns an exception recurrence into a restriction or flags a one-off bound as a recurrence", () => {
    const result = resolveDatexSchedules(
      {},
      { validPeriod: { startOfPeriod: "invalid" }, exceptionPeriod: validPeriod },
      geometry,
      null,
    );
    expect(result.restrictionSchedule).toBeUndefined();
    expect(result.droppedScheduleFields).toEqual(["exceptionPeriod"]);
    expect(result.scheduleIssues).toMatchObject([{ code: "unsupported_schedule" }]);
  });
});
