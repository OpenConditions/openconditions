import { describe, expect, test } from "vitest";
import {
  deviceFactor,
  mismatches,
  type Snapshot,
  type Window,
  windowOf,
} from "../lib/capacity-window.js";

const HOUR = 3_600_000;
const START = Date.parse("2027-01-04T00:00:00Z");
/** A look `hours` into a window whose counters have moved on `by` times. */
const look = (hours: number, by: number, over: Record<string, unknown> = {}): Snapshot => ({
  at: new Date(START + hours * HOUR).toISOString(),
  deviceBytes: 5000 + by * 3000,
  rows: [
    { kind: "identity", postmaster_start: "a", database_stats_reset: null, ...over },
    { kind: "wal", stats: { wal_bytes: String(1000 * by), wal_fpi: by } },
    { kind: "io", stats: { object: "relation", write_bytes: 400 * by, extend_bytes: 100 * by } },
    { kind: "io", stats: { object: "wal", write_bytes: 9999 * by } },
    { kind: "setting", name: "wal_compression", setting: over["compression"] ?? "zstd" },
    { kind: "selection", release: "r", feeds: over["feeds"] ?? {} },
    { kind: "table", table: "observation_latest", oid: 1, updates: 10 * by, hot_updates: 9 * by },
    { kind: "table", table: `observation_r1_d2027010${by}`, oid: 10 + by, inserts: 7 },
    { kind: "size", database: 100 + by },
  ],
});
const day = (over: Partial<Window> = {}): Window => ({
  ...windowOf([look(0, 0), look(24, 2)]),
  ...over,
});

describe("a window", () => {
  test("is the difference of each layer, apart from the others", () => {
    expect(day()).toMatchObject({
      hours: 24,
      broken: [],
      walBytes: 2000,
      relationWriteBytes: 1000,
      deviceBytes: 6000,
      databaseGrowthBytes: 2,
      writes: {
        "latest readings": { updates: 20, hot: 18 },
        // A partition that did not exist before counts whole.
        samples: { inserts: 7 },
      },
    });
  });

  test("is broken by what happened half way, also where its ends look alike", () => {
    const broken = (over: Record<string, unknown>) =>
      windowOf([look(0, 0), look(12, 1, over), look(24, 2)]).broken;
    expect(broken({ postmaster_start: "b" })).toEqual(["the database restarted"]);
    expect(broken({ compression: "off" })).toEqual(["a database setting changed"]);
    expect(broken({ feeds: { x: {} } })).toEqual(["the selection changed"]);
  });
});

describe("two windows", () => {
  const work = (polls: number) => [
    {
      source: "a",
      polls,
      failed: 0,
      held: 0,
      requests: polls,
      receivedBytes: 0,
      walBytes: 0,
      longestGapSec: 60,
    },
  ];

  test("match when one thing differs, and are told why when they do not", () => {
    const narrower = { selection: { release: "r", feeds: { x: { options: { outputs: [] } } } } };
    expect(mismatches(day(), day(narrower))).toEqual([]);
    expect(
      mismatches(
        day({ work: work(288) }),
        day({ ...narrower, settings: { wal_compression: "off" }, work: work(200) }),
      ),
    ).toEqual([
      "more than one thing differs: the selection, wal_compression",
      "a was polled 288 and 200 times",
    ]);
    expect(mismatches(day(), day({ hours: 20, from: "2027-01-05T09:00:00Z" }))).toEqual([
      "they are 24.00 and 20.00 hours long",
      "they begin at different times of the day",
    ]);
    // Around midnight, minutes apart are minutes apart.
    expect(mismatches(day(), day({ from: "2027-01-05T23:50:00Z" }))).toEqual([]);
  });

  test("tell the device's share with everyone else's writes taken out", () => {
    expect(deviceFactor(day())).toBe(3);
    expect(deviceFactor(day(), day({ deviceBytes: 1000, hours: 12 }))).toBe(2);
    const { deviceBytes: _, ...without } = day();
    expect(deviceFactor(without)).toBeUndefined();
  });
});
