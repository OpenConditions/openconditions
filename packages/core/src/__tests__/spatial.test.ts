import { expect, it } from "vitest";
import { haversineMeters, orderedLine } from "../spatial.js";

it("returns a finite great-circle distance when rounding pushes near antipodes past the asin domain", () => {
  expect(haversineMeters([0, -44.9966], [180, 44.99660001])).toBeCloseTo(20_015_086.8, 0);
});

it("measures a quarter of the equator and coincident points", () => {
  expect(haversineMeters([0, 0], [90, 0])).toBeCloseTo(10_007_543.4, 0);
  expect(haversineMeters([15, 42], [15, 42])).toBe(0);
});

it("keeps a single shared endpoint and ignores only adjacent repeated positions", () => {
  const a = [24, 60],
    b = [24.01, 60],
    c = [24.02, 60];
  const multi = (coordinates: unknown) => orderedLine({ type: "MultiLineString", coordinates });
  expect(
    multi([
      [a, a, b],
      [b, c],
    ]),
  ).toEqual([a, b, c]);
  expect(
    multi([
      [a, b],
      [b, b],
    ]),
  ).toBeUndefined();
  expect(multi([[a, b], [], [b, c]])).toBeUndefined();
  expect(
    multi([
      [a, b],
      [[24.010001, 60], c],
    ]),
  ).toBeUndefined();
});

it("rejects malformed, closed or non-finite lines without skipping coordinates", () => {
  const a = [24, 60],
    b = [24.01, 60];
  for (const coordinates of [
    [],
    [a],
    [a, b, a],
    [a, null, b],
    [a, [22, 91], b],
    [a, [Number.NaN, 60], b],
  ]) {
    expect(orderedLine({ type: "LineString", coordinates })).toBeUndefined();
  }
});
