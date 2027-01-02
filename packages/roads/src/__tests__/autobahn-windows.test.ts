import { drainSkipped } from "@openconditions/ingest-framework";
import {
  isValidityInEffectAt,
  type Validity,
  zonedWallClockToInstant,
} from "@openconditions/model";
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { parseAutobahn } from "../autobahn.js";
import { situationDrafts } from "../situation/assemble.js";
import type { SourceDescriptor } from "../types.js";

/**
 * A closure is in effect exactly while a window the publisher lists is: held
 * against the list itself at every quarter hour of its span and a day around it.
 */

const SRC: SourceDescriptor = {
  id: "de-autobahn-events",
  attribution: "Autobahn GmbH",
  country: "DE",
  license: "DL-DE-BY-2.0",
};

/** A window as `YYYY-MM-DD HH:MM` in Berlin, its end as well. */
type Window = readonly [start: string, end: string];

const QUARTER = 15 * 60_000;
const DAY = 96 * QUARTER;

const berlin = (at: string) =>
  (zonedWallClockToInstant("Europe/Berlin", at.replace(" ", "T")) as Date).getTime();
const german = (at: string) => {
  const [, yy, mm, dd, time] = /^\d\d(\d\d)-(\d\d)-(\d\d) (.+)$/.exec(at) as RegExpExecArray;
  return { date: `${dd}.${mm}.${yy}`, time };
};
/** The line the publisher writes for a window: within one day, or from one date to another. */
const line = ([start, end]: Window) => {
  const [from, to] = [german(start), german(end)];
  return from.date === to.date
    ? `${from.date} von ${from.time} bis ${to.time} Uhr.`
    : `${from.date} ${from.time} bis zum ${to.date} ${to.time} Uhr.`;
};

function validityOf(lines: readonly string[], startTimestamp?: string): Validity {
  const item = {
    identifier: "windows",
    title: "A4 | Köln-Merheim - Untereschbach",
    display_type: "CLOSURE",
    coordinate: { lat: 50.95, long: 7.1 },
    ...(startTimestamp ? { startTimestamp } : {}),
    description: ["Die Baustelle ist zu folgenden Zeiträumen gültig:", ...lines],
  };
  const events = parseAutobahn(JSON.stringify({ closure: [item] }), SRC);
  const [draft] = situationDrafts(events, { source: SRC, fetchedAt: "2026-08-01T10:00:00Z" });
  return draft?.["validity"] as Validity;
}

/** The quarter hours at which the published validity and the list disagree. */
function disagreements(validity: Validity, windows: readonly Window[]): string[] {
  const spans = windows.map(([start, end]) => [berlin(start), berlin(end)] as const);
  const first = Math.min(...spans.map(([start]) => start)) - DAY;
  const last = Math.max(...spans.map(([, end]) => end)) + DAY;
  const out: string[] = [];
  for (let at = first; at <= last; at += QUARTER) {
    const listed = spans.some(([start, end]) => at >= start && at < end);
    if (isValidityInEffectAt(validity, new Date(at)) !== listed)
      out.push(`${new Date(at).toISOString()} listed ${listed}`);
  }
  return out;
}

const night = (from: string, to: string): Window => [`${from} 20:00`, `${to} 05:00`];

describe("the windows an Autobahn closure lists", () => {
  it.each<[string, Window[]]>([
    [
      "single nights with open nights between them",
      [
        night("2026-08-13", "2026-08-14"),
        night("2026-08-17", "2026-08-18"),
        night("2026-08-18", "2026-08-19"),
      ],
    ],
    [
      "two weekends",
      [
        ["2026-08-14 22:00", "2026-08-17 05:00"],
        ["2026-08-28 22:00", "2026-08-31 05:00"],
      ],
    ],
    [
      "a night and a weekend",
      [night("2026-08-13", "2026-08-14"), ["2026-08-21 22:00", "2026-08-24 05:00"]],
    ],
    [
      "the night the clocks go forward",
      [
        night("2026-03-27", "2026-03-28"),
        night("2026-03-28", "2026-03-29"),
        night("2026-03-29", "2026-03-30"),
      ],
    ],
    [
      "the night the clocks go back",
      [
        night("2026-10-23", "2026-10-24"),
        night("2026-10-24", "2026-10-25"),
        night("2026-10-25", "2026-10-26"),
      ],
    ],
    ["a weekend over the clock change", [["2026-10-23 22:00", "2026-10-26 05:00"]]],
    [
      "a start the clocks skip, and an end they repeat",
      [
        ["2026-03-29 02:30", "2026-03-29 06:00"],
        ["2026-10-24 22:00", "2026-10-25 02:30"],
      ],
    ],
    [
      "days, nights and a whole week in one list, in no order",
      [
        ["2026-09-21 06:00", "2026-09-28 06:00"],
        ["2026-09-02 09:00", "2026-09-02 15:00"],
        night("2026-09-08", "2026-09-09"),
        ["2026-09-01 09:00", "2026-09-01 15:00"],
        ["2026-09-03 09:00", "2026-09-03 12:00"],
        night("2026-09-09", "2026-09-10"),
      ],
    ],
    [
      "windows that overlap and one listed twice",
      [
        night("2026-09-08", "2026-09-09"),
        ["2026-09-09 04:00", "2026-09-09 15:00"],
        night("2026-09-08", "2026-09-09"),
      ],
    ],
  ])("is in effect in %s and at no other time", (_, windows) => {
    expect(disagreements(validityOf(windows.map(line)), windows)).toEqual([]);
  });

  it("keeps to the list whatever the item's own start says", () => {
    const windows = [night("2026-08-13", "2026-08-14"), night("2026-08-17", "2026-08-18")];
    for (const start of ["2026-08-01T00:00:00+02:00", "2026-08-17T20:00:00+02:00"])
      expect(disagreements(validityOf(windows.map(line), start), windows), start).toEqual([]);
  });

  it("writes consecutive nights as one recurrence and a lone span as its bounds", () => {
    const nights = [13, 14, 15].map((d) => night(`2026-08-${d}`, `2026-08-${d + 1}`));
    expect(validityOf(nights.map(line)).periods).toHaveLength(1);
    const whole = validityOf([line(["2026-01-01 00:00", "2026-07-31 24:00"])]);
    expect(whole).toEqual({
      status: "active",
      start: "2025-12-31T23:00:00.000Z",
      end: "2026-07-31T22:00:00.000Z",
    });
  });

  it("reads a night written under one date as ending the next day", () => {
    const validity = validityOf(["13.08.26 von 22:00 bis 05:00 Uhr."]);
    expect(disagreements(validity, [["2026-08-13 22:00", "2026-08-14 05:00"]])).toEqual([]);
  });

  it("keeps to the item's bounds, and says so, when one window of a list cannot be read", () => {
    drainSkipped(SRC.id);
    const read = line(night("2026-08-13", "2026-08-14"));
    const validity = validityOf([read, "31.06.26 20:00 bis zum 01.07.26 05:00 Uhr."]);
    expect(validity).not.toHaveProperty("periods");
    expect(drainSkipped(SRC.id)).toEqual({ unknown_value: 1 });
  });

  it("agrees with any list, whatever its days, times and lengths", async () => {
    const pad = (n: number) => String(n).padStart(2, "0");
    // Around both clock changes, and far from either.
    const months = ["2026-03", "2026-10", "2026-06"];
    const window = fc.record({
      day: fc.integer({ min: 20, max: 30 }),
      hour: fc.integer({ min: 0, max: 23 }),
      minute: fc.constantFrom(0, 15, 30),
      length: fc.integer({ min: 1, max: 4 * 72 }),
    });
    const list = fc.array(window, { minLength: 1, maxLength: 7 });
    await fc.assert(
      fc.property(fc.constantFrom(...months), list, (month, parts) => {
        const windows = parts.flatMap(({ day, hour, minute, length }): Window[] => {
          const start = `${month}-${day} ${pad(hour)}:${pad(minute)}`;
          const wall = Date.parse(`${start.replace(" ", "T")}:00Z`) + length * QUARTER;
          const end = new Date(wall).toISOString().slice(0, 16).replace("T", " ");
          // A window inside the hour the clocks skip lasts no time at all.
          return berlin(end) > berlin(start) ? [[start, end]] : [];
        });
        if (windows.length === 0) return;
        expect(disagreements(validityOf(windows.map(line)), windows)).toEqual([]);
      }),
      { numRuns: 60 },
    );
  });
});
