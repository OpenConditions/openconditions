import { describe, expect, it } from "vitest";
import type { QueryRunner } from "../query-runner.js";
import { polledStateSec, validWhilePolled, withPolledValidity } from "../validity.js";

type Rec = Record<string, unknown>;

const registry = {
  property: (code: string) =>
    code === "charging.evse_status"
      ? ({ retention: { changeOnly: true } } as never)
      : code === "camera.image"
        ? ({ retention: { changeOnly: true, componentHistory: false } } as never)
        : code === "traffic.speed"
          ? ({ retention: { rawDays: 2 } } as never)
          : undefined,
};

const reading = (over: Rec = {}, provenance: Rec = {}): Rec => ({
  id: "r",
  property: "charging.evse_status",
  result: { type: "category", value: "available", vocabulary: "evse_status" },
  phenomenonTime: { instant: "2026-10-04T10:00:00.000Z" },
  provenance: { origin: "feed", sourceId: "fr-irve", accessMode: "bulk", ...provenance },
  ...over,
});

const CADENCE_SEC = 3600;

/** A runner answering the polling query with `untils` (source to valid until), recording the sources each asked for. */
function runner(untils: Record<string, string>): QueryRunner & { calls: unknown[][] } {
  const calls: unknown[][] = [];
  return {
    calls,
    execute: async <T>(_query: string, params?: unknown[]) => {
      calls.push(params ?? []);
      return ((params?.[0] as string[]) ?? [])
        .filter((s) => untils[s] !== undefined)
        .map((source) => ({
          source,
          polled_at: new Date(Date.parse(untils[source]!) - 2 * CADENCE_SEC * 1000),
          cadence_sec: CADENCE_SEC,
        })) as T;
    },
  };
}

it("lets a state stand for two cadences, and never less than half an hour", () => {
  expect([0, 60, 900, 901, 3600].map(polledStateSec)).toEqual([1800, 1800, 1800, 1802, 7200]);
});

describe("validWhilePolled", () => {
  it("holds for a bulk feed's reading of a change-only property only", () => {
    expect(validWhilePolled(registry, reading())).toBe(true);
    expect(validWhilePolled(registry, reading({}, { accessMode: "on_demand" }))).toBe(false);
    expect(validWhilePolled(registry, reading({}, { origin: "crowd" }))).toBe(false);
    expect(validWhilePolled(registry, reading({ property: "traffic.speed" }))).toBe(false);
  });

  it("holds for a camera image a bulk feed polls, not an on-demand one", () => {
    const image = { property: "camera.image" };
    expect(validWhilePolled(registry, reading(image, { accessMode: "bulk" }))).toBe(true);
    expect(validWhilePolled(registry, reading(image, { accessMode: "on_demand" }))).toBe(false);
  });
});

describe("withPolledValidity", () => {
  it("dates a polled reading by its source's polling, and leaves the rest as they are", async () => {
    const db = runner({ "fr-irve": "2026-10-07T12:28:00.000Z" });
    const stated = reading({ validUntil: "2026-10-07T13:00:00.000Z" });
    const speed = reading({ property: "traffic.speed" });
    const out = await withPolledValidity(db, registry, [reading(), stated, speed]);
    expect(out).toEqual([{ ...reading(), validUntil: "2026-10-07T12:28:00.000Z" }, stated, speed]);
    expect(db.calls).toEqual([[["fr-irve"]]]);
  });

  it("gives a fused reading the latest validity of its feeds, never a crowd report's", async () => {
    const db = runner({ a: "2026-10-07T12:00:00.000Z", b: "2026-10-07T12:30:00.000Z" });
    const fused = reading(
      {},
      {
        origin: "derived",
        sourceId: "@fused",
        mergedSources: [{ source: "a" }, { source: "crowd" }, { source: "b" }],
      },
    );
    const [out] = await withPolledValidity(db, registry, [fused]);
    expect(out).toEqual({ ...fused, validUntil: "2026-10-07T12:30:00.000Z" });
    expect(db.calls).toEqual([[["a", "b"]]]);
  });

  it("gives none where the source never polled successfully, and asks nothing for no such reading", async () => {
    const unknown = reading({}, { sourceId: "never-polled" });
    expect(await withPolledValidity(runner({}), registry, [unknown])).toEqual([unknown]);
    const db = runner({});
    await withPolledValidity(db, registry, [reading({}, { origin: "crowd", sourceId: "crowd" })]);
    expect(db.calls).toEqual([]);
  });
});

it("caps successful polling at a publisher snapshot expiry", async () => {
  const r = reading({
    freshness: { fetchedAt: "2026-10-07T11:00:00Z", expiresAt: "2026-10-07T11:30:00Z" },
  });
  const [out] = await withPolledValidity(runner({ "fr-irve": "2026-10-07T12:28:00Z" }), registry, [
    r,
  ]);
  expect(out?.["validUntil"]).toBe("2026-10-07T11:30:00.000Z");
});
