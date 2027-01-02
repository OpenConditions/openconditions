import { expect, it } from "vitest";
import { RoutingProfiles, type SegmentProfileGroup } from "../routing-profiles.js";

const group: SegmentProfileGroup = {
  segmentId: "1:f",
  wayId: "1",
  dir: "f",
  freeFlowKph: 70,
  fromFraction: 0,
  toFraction: 1,
  geometry: null,
  hours: { "12": 30 },
  nativeSources: ["a"],
  contributors: [{ sourceId: "a", name: "Köln" }],
  lineageComplete: true,
  permissionLicenses: ["CC0-1.0"],
};

it("budgets UTF-8 bytes for the merged profile, credits, array brackets and separators", () => {
  function render(limit?: number) {
    const profiles = new RoutingProfiles([{ sourceId: "osm", name: "OpenStreetMap" }], limit);
    profiles.add(group);
    profiles.add({ ...group, hours: { "13": 50 }, lineageComplete: false });
    profiles.add({ ...group, segmentId: "2:f", wayId: "2" });
    return profiles.finish();
  }
  const complete = render();
  const limit = Buffer.byteLength(complete);
  expect(limit).toBeGreaterThan(complete.length);
  expect(render(limit)).toBe(complete);
  expect(() => render(limit - 1)).toThrow(/byte limit/);
  const rows = JSON.parse(complete);
  expect(rows).toHaveLength(2);
  expect(rows[0]).toMatchObject({ lineage_complete: false, constrained_kph: 40 });
  expect(rows[0].contributors).toHaveLength(2);
  expect(new RoutingProfiles([], 2).finish()).toBe("[]");
  expect(() => new RoutingProfiles([], 1).finish()).toThrow(/byte limit/);
});

it("rejects a partial profile missing its clipped line", () => {
  expect(() => new RoutingProfiles([]).add({ ...group, toFraction: 0.5 })).toThrow(/geometry/);
});
