import { describe, expect, it } from "vitest";
import { parseCarsSnapshot } from "../cars.js";
import { reconcileRoadSnapshots } from "../snapshot.js";

const src = { id: "test-cars", attribution: "test", license: "CC0-1.0" };
const first = "2026-10-01T10:00:00.000Z";
const later = "2026-10-01T10:00:01.000Z";
const snapshot = (fetchedAt: string, fields: Record<string, unknown> = {}) =>
  parseCarsSnapshot(
    JSON.stringify([
      { "event-id": "x", geometry: { type: "Point", coordinates: [7, 52] }, ...fields },
    ]),
    src,
    { fetchedAt },
  );

describe("CARS snapshot comparison", () => {
  it("collapses identical undated copies without losing the display fallback", () => {
    const out = reconcileRoadSnapshots([snapshot(first), snapshot(later)]);
    expect(out.duplicates).toBe(1);
    expect(out.observations).toMatchObject([{ dataUpdatedAt: first, fetchedAt: first }]);
    expect(out.observations[0]?.situation?.sourceUpdatedAt).toBeUndefined();
  });

  it("still ranks event updates by source time and detects a changed detail time", () => {
    const event = (time: string) => snapshot(first, { "update-time": { time: Date.parse(time) } });
    const detail = (time: string) =>
      snapshot(first, { details: [{ "update-time": { time: Date.parse(time) } }] });
    expect(
      reconcileRoadSnapshots([event(later), event(first)]).observations[0]?.dataUpdatedAt,
    ).toBe(later);
    expect(() => reconcileRoadSnapshots([snapshot(first), detail(first)])).toThrow(
      "version conflict",
    );
    expect(() => reconcileRoadSnapshots([detail(first), detail(later)])).toThrow(
      "version conflict",
    );
  });
});
