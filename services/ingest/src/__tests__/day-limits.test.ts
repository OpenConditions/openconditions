import { expect, it } from "vitest";
import { type DayUse, type FeedUse, waitsForDay } from "../capacity/day.js";
import { dayOver, trialOver } from "../capacity/over-limit.js";

const feed = (id: string, download: number, more: Partial<FeedUse> = {}): FeedUse => ({
  id,
  events: false,
  role: "primary",
  download,
  wal: 0,
  cpuMs: 0,
  unmeasured: false,
  ...more,
});
const day = (feeds: FeedUse[], over: Partial<DayUse> = {}): DayUse => ({
  feeds,
  other: { download: 0, wal: 0, cpuMs: 0 },
  peaks: new Map(),
  ...over,
});
const limits = { downloadPerDay: 1000 };
/** The feeds that wait, in the order given. */
const waiting = (use: DayUse, of = limits as Parameters<typeof waitsForDay>[2]) =>
  use.feeds.filter(({ id }) => waitsForDay(id, use, of)).map(({ id }) => id);

it("holds only the feed that takes the most while the last day is past a limit", () => {
  const use = [feed("roads", 800), feed("parking", 150), feed("charging", 100)];
  expect(waiting(day(use))).toEqual(["roads"]);
  // At the limit, or once what it took left the last 24 hours, everything goes on.
  expect(waiting(day([feed("roads", 750), ...use.slice(1)]))).toEqual([]);
});

it("holds as many as make up for the excess, largest first", () => {
  const use = [feed("a", 300), feed("b", 900), feed("c", 700), feed("d", 50)];
  // 950 too much: b alone does not make up for it, b and c do.
  expect(waiting(day(use))).toEqual(["b", "c"]);
});

it("counts warnings and never lets them wait in place of another feed", () => {
  const use = [feed("alerts", 900, { events: true }), feed("parking", 150), feed("roads", 200)];
  // 250 too much, which only the two others can make up for, and only together.
  expect(waiting(day(use))).toEqual(["parking", "roads"]);
  expect(waitsForDay("new", day(use), limits)).toBeUndefined();
});

it("adds nothing while all that can wait does not make up for it", () => {
  const use = day([feed("parking", 10)], { other: { download: 5000, wal: 0, cpuMs: 0 } });
  expect(waitsForDay("parking", use, limits)).toBeDefined();
  expect(waitsForDay("new", use, limits)).toBeDefined();
});

it("holds only the feed whose client does not count, and says what is missing", () => {
  const use = day([feed("shy", 0, { unmeasured: true }), feed("parking", 150)]);
  expect(waiting(use)).toEqual(["shy"]);
  expect(dayOver(waitsForDay("shy", use, limits)!)).toMatch(/cannot be checked: the client/);
  expect(waiting(use, {})).toEqual([]);
});

it("needs a device factor to judge what the device writes", () => {
  const use = day([feed("roads", 0, { wal: 600 }), feed("parking", 0, { wal: 10 })]);
  expect(waiting(use, { deviceWritesPerDay: 1000, deviceWriteFactor: 2 })).toEqual(["roads"]);
  const over = waitsForDay("parking", use, { deviceWritesPerDay: 1000 })!;
  expect(dayOver(over)).toMatch(/no device factor is declared/);
});

it("keeps no limit for what the process cannot read of itself", () => {
  const use = day([feed("parking", 0)]);
  const reads = { cpu: false, memory: false };
  for (const [name, text] of [
    ["cpuMsPerDay", /cannot read the CPU counter/],
    ["peakMemoryBytes", /cannot read the memory peak/],
  ] as const) {
    expect(dayOver(waitsForDay("parking", use, { [name]: 1000 }, reads)!)).toMatch(text);
    expect(waitsForDay("parking", use, { [name]: 1000 })).toBeUndefined();
  }
  expect(waitsForDay("parking", use, limits, reads)).toBeUndefined();
});

it("holds who raised the memory peak, for the day it did, and nobody else for a peak that stays", () => {
  const peaks = new Map([
    ["primary", 900],
    ["heavy", 300],
  ]);
  const use = day([feed("big", 0, { raisedTo: 900 }), feed("parking", 0)], { peaks });
  expect(waiting(use, { peakMemoryBytes: 1000 })).toEqual(["big"]);
  expect(waiting(use, { peakMemoryBytes: 1200 })).toEqual([]);
  // A day later none of its polls raised it, though the counter still says so.
  expect(waiting(day([feed("big", 0)], { peaks }), { peakMemoryBytes: 1000 })).toEqual([]);
});

it("says which limit, by how much and what to change", () => {
  const over = { limit: "downloadPerDay", allowed: 1e9, needs: 1.6e9, own: 1.4e9 } as const;
  expect(trialOver(over)).toBe(
    "its trial measured 1.4 GB of downloads a day. With everything else that makes 1.6 GB, 600 MB more than the limit of 1.0 GB. " +
      "Raise the limit by that much, ask for it less often, keep fewer outputs or pause another feed",
  );
  expect(dayOver(over)).toMatch(
    /^the last 24 hours took 1\.6 GB of downloads, and the limit is 1\.0 GB/,
  );
  expect(trialOver({ ...over, limit: "databaseBytes" })).not.toMatch(/a day|less often/);
});
