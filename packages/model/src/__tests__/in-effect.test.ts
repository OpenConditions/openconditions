import { describe, expect, it, vi } from "vitest";
import { isInEffectAt, nextScheduleTransition } from "../schedule/in-effect.js";

const BERLIN = "Europe/Berlin";

/** One window from Mon 2026-10-05 20:00 to Thu 2026-10-08 05:00 Berlin time, once. */
const ONE_OFF = {
  startDate: "2026-10-05",
  endDate: "2026-10-05",
  startTime: "20:00:00",
  duration: "P2DT9H",
  scheduleTimezone: BERLIN,
};

describe("a one-off window longer than a day", () => {
  it("is in effect throughout, and not after it ends", () => {
    const ev = { schedule: [ONE_OFF] };
    expect(isInEffectAt(ev, new Date("2026-10-05T17:59:00Z"))).toBe(false);
    expect(isInEffectAt(ev, new Date("2026-10-07T12:00:00Z"))).toBe(true);
    expect(isInEffectAt(ev, new Date("2026-10-08T02:59:00Z"))).toBe(true);
    expect(isInEffectAt(ev, new Date("2026-10-08T03:00:00Z"))).toBe(false);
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

  it("is DST-correct: 02:30 local on the spring-forward day resolves, not throws", () => {
    const ev = { schedule: [{ startTime: "02:30", duration: "PT1H", scheduleTimezone: BERLIN }] };
    expect(() => isInEffectAt(ev, new Date("2026-03-29T01:00:00Z"))).not.toThrow();
  });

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
    expect(nextScheduleTransition([apia], new Date("2011-12-23T10:00Z"))).toBe(
      "2011-12-30T10:00:00.000Z",
    );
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
