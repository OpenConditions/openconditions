import type { SpineSegment } from "../types.js";

export function seg(
  id: string,
  coords: [number, number][],
  opts: Partial<SpineSegment> = {},
): SpineSegment {
  const [wayId, dir] = id.split(":");
  return {
    segmentId: id,
    wayId: Number(wayId),
    dir: dir as "f" | "b",
    highway: "motorway",
    ref: "A 46",
    coords,
    lengthM: 0,
    ...opts,
  };
}

export function b9Pair(): SpineSegment[] {
  const options = { highway: "primary", ref: "B 9", lengthM: 2100 } as const;
  return [
    seg(
      "30:f",
      [
        [6.8, 51.197],
        [6.83, 51.197],
      ],
      options,
    ),
    seg(
      "30:b",
      [
        [6.83, 51.197],
        [6.8, 51.197],
      ],
      options,
    ),
  ];
}
