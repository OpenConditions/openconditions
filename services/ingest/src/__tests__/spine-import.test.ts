import type { SpineSegment } from "@openconditions/road-network";
import { expect, it } from "vitest";
import { spineToWays } from "../ops/smoke-road-restrictions-database.integration.js";

it("restores original OSM coordinates for backward-only ways and emits paired ways once", () => {
  const segment = (wayId: number, dir: "f" | "b"): SpineSegment => ({
    wayId,
    dir,
    segmentId: `${wayId}:${dir}`,
    coords:
      dir === "b"
        ? [
            [7, 51],
            [6, 51],
          ]
        : [
            [6, 51],
            [7, 51],
          ],
    ref: "A 1",
    highway: "motorway",
    lengthM: 70000,
  });
  const reverse = segment(1, "b");
  const ways = spineToWays([reverse, segment(2, "b"), segment(2, "f"), segment(3, "f")]);
  expect(ways).toMatchObject([
    {
      wayId: 1,
      oneway: true,
      onewayReversed: true,
      coords: [
        [6, 51],
        [7, 51],
      ],
    },
    {
      wayId: 2,
      oneway: false,
      coords: [
        [6, 51],
        [7, 51],
      ],
    },
    {
      wayId: 3,
      oneway: true,
      coords: [
        [6, 51],
        [7, 51],
      ],
    },
  ]);
  expect(reverse.coords[0]).toEqual([7, 51]);
});
