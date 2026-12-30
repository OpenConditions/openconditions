import { describe, expect, it, vi } from "vitest";
import {
  isInEffectAt,
  nextScheduleTransition,
  parseHhMm,
  scheduleStateAt,
} from "../schedule/in-effect.js";
import { zonedWallClockToInstant } from "../schedule/wall-clock.js";

const BERLIN = "Europe/Berlin";

/** One window from Mon 2026-10-05 20:00 to Thu 2026-10-08 05:00 Berlin time, once. */
const ONE_OFF = {
  startDate: "2026-10-05",
  endDate: "2026-10-05",
  startTime: "20:00:00",
  duration: "P2DT9H",
  scheduleTimezone: BERLIN,
};

describe("local clock prefixes", () => {
  it.each([
    ["8:05:00+02:00", 485],
    ["23:59", 1439],
    ["24:00", 1440],
    ["24:01", null],
    ["25:00", null],
    ["10:60", null],
    ["sunset", null],
    [undefined, null],
  ] as const)("reads %s in minutes with bounded hours and minutes", (clock, expected) => {
    expect(parseHhMm(clock)).toBe(expected);
  });
});

describe("a one-off window longer than a day", () => {
  it("is in effect throughout, and not after it ends", () => {
    const ev = { schedule: [ONE_OFF] };
    expect(isInEffectAt(ev, new Date("2026-10-05T17:59:00Z"))).toBe(false);
    expect(isInEffectAt(ev, new Date("2026-10-07T12:00:00Z"))).toBe(true);
    expect(isInEffectAt(ev, new Date("2026-10-08T02:59:00Z"))).toBe(true);
    expect(isInEffectAt(ev, new Date("2026-10-08T03:00:00Z"))).toBe(false);
  });

  it("keeps a single start beyond the recurring lookback and finds its exact end", () => {
    const works = { ...ONE_OFF, duration: "P900D" };
    const at = new Date("2028-05-10T12:00Z");
    const end = Date.parse("2026-10-05T18:00Z") + 900 * 86_400_000;
    expect(scheduleStateAt(works, at)).toBe("in");
    expect(scheduleStateAt(works, new Date(end - 1))).toBe("in");
    expect(scheduleStateAt(works, new Date(end))).toBe("out");
    expect(nextScheduleTransition([works], at, end - 1)).toBeNull();
    expect(nextScheduleTransition([works], at)).toBe(new Date(end).toISOString());
    expect(scheduleStateAt({ ...works, exceptDate: [works.startDate] }, at)).toBe("out");
    expect(nextScheduleTransition([{ ...works, byDay: ["WE"] }], at)).toBeNull();
  });

  it("ends at its exact end", () => {
    expect(nextScheduleTransition([ONE_OFF], new Date("2026-10-07T12:00:00Z"))).toBe(
      "2026-10-08T03:00:00.000Z",
    );
  });
});

describe("isInEffectAt", () => {
  it("treats an event with no temporal info as always in effect", () => {
    expect(isInEffectAt({}, new Date("2026-09-06T10:00:00Z"))).toBe(true);
  });

  it("uses validFrom/validTo when there is no schedule", () => {
    const ev = { validFrom: "2026-09-06T08:00:00Z", validTo: "2026-09-06T16:00:00Z" };
    expect(isInEffectAt(ev, new Date("2026-09-06T07:59:00Z"))).toBe(false);
    expect(isInEffectAt(ev, new Date("2026-09-06T12:00:00Z"))).toBe(true);
    expect(isInEffectAt(ev, new Date("2026-09-06T16:00:00Z"))).toBe(false);
    expect(isInEffectAt(ev, new Date("2026-09-06T16:01:00Z"))).toBe(false);
  });

  it("a schedule narrows the coarse window: nightly 20:00-05:00 local", () => {
    const ev = {
      validFrom: "2026-09-01T00:00:00Z",
      validTo: "2026-09-30T00:00:00Z",
      schedule: [
        {
          startTime: "20:00",
          duration: "PT9H",
          byDay: ["MO", "TU", "WE", "TH", "FR"],
          scheduleTimezone: BERLIN,
        },
      ],
    };
    // Tue 2026-09-08 12:00 Berlin (10:00Z) -> outside the nightly window
    expect(isInEffectAt(ev, new Date("2026-09-08T10:00:00Z"))).toBe(false);
    // Tue 22:00 Berlin (20:00Z) -> inside
    expect(isInEffectAt(ev, new Date("2026-09-08T20:00:00Z"))).toBe(true);
    // Wed 03:00 Berlin (01:00Z) -> still inside Tuesday's occurrence (overnight)
    expect(isInEffectAt(ev, new Date("2026-09-09T01:00:00Z"))).toBe(true);
    // Sat 22:00 Berlin -> byDay excludes SA
    expect(isInEffectAt(ev, new Date("2026-09-12T20:00:00Z"))).toBe(false);
  });

  it("a matching schedule occurrence does not revive an expired validity span", () => {
    const ev = {
      validFrom: "2026-09-01T00:00:00Z",
      validTo: "2026-09-30T00:00:00Z",
      schedule: [{ startTime: "20:00", duration: "PT9H", scheduleTimezone: BERLIN }],
    };
    // Inside a nightly occurrence, but eight months after the closure ended.
    expect(isInEffectAt(ev, new Date("2027-05-05T20:00:00Z"))).toBe(false);
  });

  it("a matching schedule occurrence does not start a closure before its validFrom", () => {
    const ev = {
      validFrom: "2027-01-01T00:00:00Z",
      schedule: [{ startTime: "20:00", duration: "PT9H", scheduleTimezone: BERLIN }],
    };
    expect(isInEffectAt(ev, new Date("2026-09-08T20:00:00Z"))).toBe(false);
    // Same time of day, once the span has started.
    expect(isInEffectAt(ev, new Date("2027-01-04T20:00:00Z"))).toBe(true);
  });

  it("is in effect only where the span and an occurrence overlap", () => {
    const ev = {
      validFrom: "2026-09-01T00:00:00Z",
      validTo: "2026-09-30T00:00:00Z",
      schedule: [{ startTime: "20:00", duration: "PT9H", scheduleTimezone: BERLIN }],
    };
    expect(isInEffectAt(ev, new Date("2026-09-08T20:00:00Z"))).toBe(true);
  });

  it("honours exceptDate and endTime fallback when duration is absent", () => {
    const ev = {
      schedule: [
        {
          startTime: "09:00",
          endTime: "11:00",
          exceptDate: ["2026-09-07"],
          scheduleTimezone: BERLIN,
        },
      ],
    };
    expect(isInEffectAt(ev, new Date("2026-09-08T08:00:00Z"))).toBe(true); // 10:00 Berlin
    expect(isInEffectAt(ev, new Date("2026-09-07T08:00:00Z"))).toBe(false); // excepted day
  });

  it.each([
    [BERLIN, "2026-03-29T02:30", "2026-03-29T01:30:00.000Z"],
    ["America/New_York", "2026-03-08T02:30", "2026-03-08T07:30:00.000Z"],
    ["Australia/Lord_Howe", "2026-10-04T02:15", "2026-10-03T15:45:00.000Z"],
    [BERLIN, "2026-10-25T02:30", "2026-10-25T01:30:00.000Z"],
    ["America/New_York", "2026-11-01T01:30", "2026-11-01T05:30:00.000Z"],
    ["America/New_York", "2026-03-08T03:30", "2026-03-08T07:30:00.000Z"],
  ])(
    "resolves %s %s forward through gaps and keeps repeated and ordinary times",
    (zone, clock, expected) => {
      expect(zonedWallClockToInstant(zone, clock)?.toISOString()).toBe(expected);
    },
  );

  it.each(["14:90:00", "14:05:80", "24:00:00"])(
    "rejects overflowing clock components in %s",
    (clock) => {
      expect(zonedWallClockToInstant("UTC", `2026-04-04T${clock}`)).toBeNull();
      expect(
        scheduleStateAt(
          { scheduleTimezone: "UTC", startTime: clock },
          new Date("2026-04-04T12:00Z"),
        ),
      ).toBe("unevaluable");
    },
  );

  it("a zone-less schedule never suppresses", () => {
    const ev = { schedule: [{ startTime: "20:00", duration: "PT1H" } as never] };
    expect(isInEffectAt(ev, new Date("2026-09-08T10:00:00Z"))).toBe(true);
  });

  it.each([
    ["a plain wall clock", "20:00"],
    ["a UTC offset suffix", "20:00:00+02:00"],
    ["a Z suffix", "20:00:00Z"],
  ])("evaluates a nightly 20:00 window written with %s", (_label, startTime) => {
    // All three denote 20:00 local: a zone suffix is dropped rather than
    // applied, because a recurrence's time of day is local to its own
    // scheduleTimezone. Same expectations as the plain-wall-clock control.
    const ev = { schedule: [{ startTime, duration: "PT9H", scheduleTimezone: BERLIN }] };
    expect(isInEffectAt(ev, new Date("2026-09-08T10:00:00Z"))).toBe(false); // 12:00 Berlin
    expect(isInEffectAt(ev, new Date("2026-09-08T20:00:00Z"))).toBe(true); // 22:00 Berlin
    expect(isInEffectAt(ev, new Date("2026-09-09T01:00:00Z"))).toBe(true); // 03:00, overnight
  });

  it("zero-pads a 1-digit hour instead of failing closed", () => {
    const ev = { schedule: [{ startTime: "8:00", duration: "PT9H", scheduleTimezone: BERLIN }] };
    expect(isInEffectAt(ev, new Date("2026-09-08T10:00:00Z"))).toBe(true); // 12:00 Berlin
    expect(isInEffectAt(ev, new Date("2026-09-08T20:00:00Z"))).toBe(false); // 22:00 Berlin
  });

  it("an unparseable start time never suppresses", () => {
    const ev = { schedule: [{ startTime: "sunset", duration: "PT1H", scheduleTimezone: BERLIN }] };
    expect(isInEffectAt(ev, new Date("2026-09-08T10:00:00Z"))).toBe(true);
  });

  it("an unknown timezone never suppresses", () => {
    const ev = {
      schedule: [{ startTime: "20:00", duration: "PT1H", scheduleTimezone: "Nowhere/Atlantis" }],
    };
    expect(isInEffectAt(ev, new Date("2026-09-08T10:00:00Z"))).toBe(true);
  });
});

describe("recurrence and duration", () => {
  const daily = { startDate: "2026-10-01", duration: "PT1H", scheduleTimezone: "UTC" };
  it("stops a daily rule once its only occurrence has ended", () => {
    const once = { ...daily, repeatCount: 1 };
    const at = new Date("2026-10-02T00:15Z");
    expect(scheduleStateAt(once, at)).toBe("out");
    expect(nextScheduleTransition([once], at)).toBeNull();
  });
  it("counts only eligible starts and lets the last occurrence run overnight", () => {
    const rule = {
      ...daily,
      repeatCount: 2,
      byDay: ["TH", "FR", "SA"],
      exceptDate: ["2026-10-02"],
      startTime: "23:00",
      duration: "PT2H",
    };
    expect(nextScheduleTransition([rule], new Date("2026-10-02T12:00Z"))).toBe(
      "2026-10-03T23:00:00.000Z",
    );
    expect(scheduleStateAt(rule, new Date("2026-10-04T00:15Z"))).toBe("in");
    expect(nextScheduleTransition([rule], new Date("2026-10-04T00:15Z"))).toBe(
      "2026-10-04T01:00:00.000Z",
    );
    expect(nextScheduleTransition([rule], new Date("2026-10-04T01:00Z"))).toBeNull();
  });
  it.each([
    ["P1W", "2026-10-08"],
    ["P2W", "2026-10-15"],
    ["P2D", "2026-10-03"],
  ])("honours %s between local starts", (repeatFrequency, next) => {
    const rule = { ...daily, repeatFrequency };
    const at = new Date("2026-10-02T00:15Z");
    expect(scheduleStateAt(rule, at)).toBe("out");
    expect(nextScheduleTransition([rule], at)).toBe(`${next}T00:00:00.000Z`);
  });
  it("selects several weekdays per week across a change in UTC offset", () => {
    const rule = {
      scheduleTimezone: BERLIN,
      repeatFrequency: "P1W",
      byDay: ["MO", "FR"],
      startTime: "09:00",
      duration: "PT1H",
    };
    expect(scheduleStateAt(rule, new Date("2026-10-23T07:05Z"))).toBe("in");
    expect(nextScheduleTransition([rule], new Date("2026-10-23T09:00Z"))).toBe(
      "2026-10-26T08:00:00.000Z",
    );
  });
  it("keeps the end of a full week when a shorter spring day pushes it past midnight", () => {
    const rule = {
      scheduleTimezone: BERLIN,
      startDate: "2026-03-23",
      repeatCount: 1,
      startTime: "23:30",
      duration: "P1W",
    };
    const at = new Date("2026-03-30T22:15Z");
    expect(scheduleStateAt(rule, at)).toBe("in");
    expect(nextScheduleTransition([rule], at)).toBe("2026-03-30T22:30:00.000Z");
  });
  it("uses the week containing the first permitted start as the first of alternating weeks", () => {
    const rule = { ...daily, repeatFrequency: "P2W", byDay: ["MO", "FR"] };
    expect(nextScheduleTransition([rule], new Date("2026-10-02T00:00Z"))).toBe(
      "2026-10-02T01:00:00.000Z",
    );
    expect(nextScheduleTransition([rule], new Date("2026-10-03T00:00Z"))).toBe(
      "2026-10-12T00:00:00.000Z",
    );
  });
  it("retains a week-long occurrence past its last eligible start date", () => {
    const week = { ...daily, duration: "P1W", endDate: daily.startDate };
    const at = new Date("2026-10-03T12:00Z");
    expect(scheduleStateAt(week, at)).toBe("in");
    expect(nextScheduleTransition([week], at)).toBe("2026-10-08T00:00:00.000Z");
  });
  it.each([
    { duration: "P1M" },
    { duration: "P1Y" },
    { repeatFrequency: "PT2H" },
    { repeatFrequency: "P0D" },
    { startDate: undefined, repeatCount: 1 },
    { startDate: undefined, repeatFrequency: "P1W" },
  ])("treats unsupported or unanchored rules as unevaluable (%j)", (over) => {
    const rule = { ...daily, ...over };
    const at = new Date("2026-10-03T12:00Z");
    expect(scheduleStateAt(rule, at)).toBe("unevaluable");
    expect(nextScheduleTransition([rule], at)).toBeNull();
  });
});

describe("nextScheduleTransition", () => {
  const nightly = [{ startTime: "20:00", duration: "PT9H", scheduleTimezone: "Europe/Berlin" }];

  it("finds the next inactive-to-active transition in the schedule timezone", () => {
    expect(nextScheduleTransition(nightly, new Date("2026-09-11T10:00:00.000Z"))).toBe(
      "2026-09-11T18:00:00.000Z",
    );
  });

  it("finds tonight's end without converting a year of future wall clocks", () => {
    const conversions = vi.spyOn(Intl.DateTimeFormat.prototype, "formatToParts");
    try {
      expect(nextScheduleTransition(nightly, new Date("2026-09-11T20:00:00.000Z"))).toBe(
        "2026-09-12T03:00:00.000Z",
      );
      expect(conversions.mock.calls.length).toBeLessThan(64);
    } finally {
      conversions.mockRestore();
    }
  });

  it("skips boundaries covered by a schedule in another zone", () => {
    const newYork = { startTime: "22:00", duration: "PT3H", scheduleTimezone: "America/New_York" };
    expect(nextScheduleTransition([...nightly, newYork], new Date("2026-09-11T20:00Z"))).toBe(
      "2026-09-12T05:00:00.000Z",
    );
  });

  it("keeps the complete lookback and carries later ends into the full search", () => {
    const once = {
      scheduleTimezone: "UTC",
      startDate: "2026-08-25",
      endDate: "2026-08-25",
      startTime: "22:00",
    };
    const at = new Date("2026-09-11T20:00Z");
    expect(nextScheduleTransition([{ ...once, duration: "P17D" }], at)).toBe(
      "2026-09-11T22:00:00.000Z",
    );
    expect(nextScheduleTransition([{ ...once, duration: "P27D" }], at)).toBe(
      "2026-09-21T22:00:00.000Z",
    );
  });

  it("includes the exact week boundary even when a zone skipped a calendar day", () => {
    const apia = { scheduleTimezone: "Pacific/Apia", startDate: "2011-12-31", duration: "PT1H" };
    const at = new Date("2011-12-23T10:00Z");
    const boundary = "2011-12-30T10:00:00.000Z";
    expect(nextScheduleTransition([apia], at)).toBe(boundary);
    expect(nextScheduleTransition([apia], at, Date.parse(boundary) - 1)).toBeNull();
    expect(nextScheduleTransition([apia], at, Date.parse(boundary))).toBe(boundary);
  });

  it("orders the first unscanned local date before a later candidate across the date line", () => {
    // At 23:59 on Dec 24 in Apia, Jan 3 is ten local dates away. Samoa skipped Dec 30.
    const apia = { scheduleTimezone: "Pacific/Apia", startDate: "2012-01-03", duration: "PT2H" };
    const utc = {
      scheduleTimezone: "UTC",
      startDate: "2012-01-02",
      startTime: "11:00",
      duration: "PT2H",
    };
    expect(nextScheduleTransition([utc, apia], new Date("2011-12-25T09:59:59.999Z"))).toBe(
      "2012-01-02T10:00:00.000Z",
    );
  });

  it.each(["2026-03-29", "2026-10-25"])("keeps Berlin's DST resolution on %s", (day) => {
    const schedule = { scheduleTimezone: BERLIN, startTime: "02:30", duration: "PT1H" };
    expect(nextScheduleTransition([schedule], new Date(`${day}T00:00Z`))).toBe(
      `${day}T01:30:00.000Z`,
    );
  });

  it("includes local day 366 and excludes day 367", () => {
    const at = new Date("2026-01-01T00:00Z");
    const sparse = { scheduleTimezone: "UTC", startDate: "2027-01-02", duration: "PT2H" };
    expect(nextScheduleTransition([sparse], at)).toBe("2027-01-02T00:00:00.000Z");
    expect(nextScheduleTransition([{ ...sparse, exceptDate: ["2027-01-02"] }], at)).toBeNull();
  });

  it("keeps an unevaluable schedule in the aggregate even when it supplies no candidates", () => {
    const unreadable = { scheduleTimezone: "Nowhere/Atlantis" };
    expect(nextScheduleTransition([ONE_OFF, unreadable], new Date("2026-10-05T12:00Z"))).toBeNull();
  });

  it("returns null when overlapping occurrences keep the schedule continuously active", () => {
    const continuous = { scheduleTimezone: "UTC", duration: "PT25H" };
    expect(nextScheduleTransition([continuous], new Date("2026-09-11T20:00Z"))).toBeNull();
  });
});
