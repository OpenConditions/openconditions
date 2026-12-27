import { expect, it } from "vitest";
import { haversineMeters } from "../spatial.js";

it("returns a finite great-circle distance when rounding pushes near antipodes past the asin domain", () => {
  expect(haversineMeters([0, -44.9966], [180, 44.99660001])).toBeCloseTo(20_015_086.8, 0);
});

it("measures a quarter of the equator and coincident points", () => {
  expect(haversineMeters([0, 0], [90, 0])).toBeCloseTo(10_007_543.4, 0);
  expect(haversineMeters([15, 42], [15, 42])).toBe(0);
});
