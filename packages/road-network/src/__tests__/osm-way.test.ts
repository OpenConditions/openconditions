import { expect, it } from "vitest";
import { isOsmWay } from "../osm-way.js";

const way = {
  wayId: 1,
  coords: [
    [5, 52],
    [5.1, 52],
  ],
  highway: "primary",
  oneway: false,
};

it("accepts a way with any of its tags", () => {
  expect(isOsmWay(way)).toBe(true);
  expect(
    isOsmWay({
      ...way,
      oneway: true,
      onewayReversed: true,
      ref: "A1",
      name: "x",
      maxspeedKph: 80,
    }),
  ).toBe(true);
});

it.each([
  ["nothing", null],
  ["a missing member", { ...way, highway: undefined }],
  ["an unknown member", { ...way, region: "nl" }],
  ["an inherited member's name", { ...way, constructor: 1 }],
  ["an id past the safe integers", { ...way, wayId: 2 ** 53 }],
  ["a line of one position", { ...way, coords: [[5, 52]] }],
  ["a position with an altitude", { ...way, coords: [...way.coords, [5, 52, 1]] }],
  ["a position of text", { ...way, coords: [...way.coords, ["5", 52]] }],
  ["a speed of nothing", { ...way, maxspeedKph: 0 }],
])("refuses %s", (_what, value) => {
  expect(isOsmWay(value)).toBe(false);
});
