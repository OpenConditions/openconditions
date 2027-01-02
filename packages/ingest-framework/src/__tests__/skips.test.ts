import { beforeEach, describe, expect, it } from "vitest";
import {
  __resetSkips,
  addSkips,
  drainSkipped,
  drainUnread,
  keepPart,
  recordEnded,
  recordOver,
  recordSkipped,
  recordUnread,
  skippedRecords,
} from "../skips.js";

describe("skip tally", () => {
  beforeEach(() => __resetSkips());

  it("counts per source and reason, and drains once", () => {
    recordSkipped("a", "malformed");
    recordSkipped("a", "malformed", 2);
    recordSkipped("a", "unknown_value", 4);
    recordSkipped("b", "no_geometry", 0);
    expect(drainSkipped("b")).toEqual({});
    expect(drainSkipped("a")).toEqual({ malformed: 3, unknown_value: 4 });
    expect(drainSkipped("a")).toEqual({});
  });

  it("counts dropped records apart from unread values", () => {
    expect(
      skippedRecords({ no_geometry: 1, unknown_type: 2, malformed: 3, unknown_value: 9 }),
    ).toBe(6);
    expect(addSkips({ malformed: 1 }, { malformed: 2, unknown_type: 1 })).toEqual({
      malformed: 3,
      unknown_type: 1,
    });
  });
});

describe("an entry that nobody can read and that is said to have ended", () => {
  beforeEach(() => __resetSkips());
  const unread = () => {
    recordUnread("a", "no_geometry", ["over", "stands"]);
    keepPart("a", "over-part");
    keepPart("a", "part");
  };
  const ended = () => recordEnded("a", "over", "over-part");

  it.each([
    ["before", [ended, unread]],
    ["after", [unread, ended]],
  ])("has ended, said %s it was left out", (_, steps) => {
    for (const step of steps) step();
    // Passed on although every entry names its record.
    expect(drainUnread("a")).toEqual({
      entries: 1,
      ids: ["stands"],
      unnamed: 0,
      parts: ["part"],
      settled: ["over"],
    });
  });

  it("stands while another entry names it that nobody can read, where neither is the newer", () => {
    const over = () => recordOver("a", ["over", "gone"], "no_geometry");
    for (const steps of [
      [over, unread],
      [unread, over],
    ]) {
      for (const step of steps) step();
      expect(drainUnread("a")).toMatchObject({
        entries: 2,
        ids: ["over", "stands"],
        unnamed: 0,
        parts: ["over-part", "part"],
        settled: ["gone"],
      });
    }
    expect(drainSkipped("a")).toEqual({ no_geometry: 4 });
  });
});
