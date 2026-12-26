import { describe, expect, it, vi } from "vitest";
import { bindEvent, toBindInput } from "../bind-event.js";
import * as geo from "../geo.js";
import { polylineLengthM, projectOntoPolyline } from "../geo.js";
import type { SpineSegment, SpineSubgraph } from "../types.js";

const offsetTo = (s: SpineSegment, p: [number, number]): number =>
  projectOntoPolyline(p, s.coords).offsetM;

function seg(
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

// A dual carriageway: eastbound ways 10,11,12 (oneway, f only) at lat 51.2000,
// westbound ways 20,21,22 at lat 51.2003 (~33 m north), digitised west-bound.
const E = [
  seg("10:f", [
    [6.8, 51.2],
    [6.81, 51.2],
  ]),
  seg("11:f", [
    [6.81, 51.2],
    [6.82, 51.2],
  ]),
  seg("12:f", [
    [6.82, 51.2],
    [6.83, 51.2],
  ]),
];
const W = [
  seg("22:f", [
    [6.83, 51.2003],
    [6.82, 51.2003],
  ]),
  seg("21:f", [
    [6.82, 51.2003],
    [6.81, 51.2003],
  ]),
  seg("20:f", [
    [6.81, 51.2003],
    [6.8, 51.2003],
  ]),
];
// A parallel bidirectional Bundesstraße 300 m south, both directions.
const B = [
  seg(
    "30:f",
    [
      [6.8, 51.197],
      [6.83, 51.197],
    ],
    { highway: "primary", ref: "B 9" },
  ),
  seg(
    "30:b",
    [
      [6.83, 51.197],
      [6.8, 51.197],
    ],
    { highway: "primary", ref: "B 9" },
  ),
];
// A different road 22 m north of the Bundesstraße: same class, same heading,
// so only the stated ref tells the two apart.
const L = [
  seg(
    "40:f",
    [
      [6.8, 51.1974],
      [6.83, 51.1974],
    ],
    { highway: "primary", ref: "L 137" },
  ),
];
for (const s of [...E, ...W, ...B, ...L])
  s.lengthM = 700 * (s.coords.length - 1) * (/^(30|40)/.test(s.segmentId) ? 3 : 1);
const spine: SpineSubgraph = { segments: [...E, ...W, ...B, ...L] };

/** Two consecutive ways of one isolated carriageway, meeting at a node. */
const chain: SpineSubgraph = {
  segments: [
    seg("50:f", [
      [7.0, 51.0],
      [7.01, 51.0],
    ]),
    seg("51:f", [
      [7.01, 51.0],
      [7.02, 51.0],
    ]),
  ],
};
/** Two parallel same-heading roads 30 m apart: the bearing cannot separate them. */
const parallel: SpineSubgraph = {
  segments: [
    seg("60:f", [
      [7.0, 51.0],
      [7.02, 51.0],
    ]),
    seg("61:f", [
      [7.0, 51.00027],
      [7.02, 51.00027],
    ]),
  ],
};
/** The `parallel` fixture again, but the neighbouring road carries another ref. */
const parallelOtherRef: SpineSubgraph = {
  segments: [
    seg("80:f", [
      [7.0, 51.0],
      [7.02, 51.0],
    ]),
    seg(
      "81:f",
      [
        [7.0, 51.00027],
        [7.02, 51.00027],
      ],
      { ref: "L 5" },
    ),
  ],
};
/** Two roads 30 m apart carrying different refs, for events sampled midway. */
const midway: SpineSubgraph = {
  segments: [
    seg("90:f", [
      [7.0, 51.0],
      [7.02, 51.0],
    ]),
    seg(
      "91:f",
      [
        [7.0, 51.00027],
        [7.02, 51.00027],
      ],
      { ref: "L 5" },
    ),
  ],
};
/** The same pair, with the neighbouring road carrying no ref at all. */
const midwayRefless: SpineSubgraph = {
  segments: [
    seg("90:f", [
      [7.0, 51.0],
      [7.02, 51.0],
    ]),
    seg(
      "91:f",
      [
        [7.0, 51.00027],
        [7.02, 51.00027],
      ],
      { ref: null },
    ),
  ],
};
/**
 * A strong rival heading 44° away, plus a short parallel stub that is weaker
 * everywhere and only in reach of samples the angled rival also covers.
 */
const masked: SpineSubgraph = {
  segments: [
    seg("72:f", [
      [7.0, 51.0],
      [7.02, 51.0],
    ]),
    seg("73:f", [
      [7.01, 51.0001],
      [7.0105, 51.0004],
    ]),
    seg("74:f", [
      [7.009857, 51.00033],
      [7.010143, 51.00033],
    ]),
  ],
};
/**
 * The same idea spread out: the angled rival is strongest near one end of the
 * event and the parallel stub only reaches samples near the other end.
 */
const maskedAcross: SpineSubgraph = {
  segments: [
    seg("82:f", [
      [7.0, 51.0],
      [7.02, 51.0],
    ]),
    seg("83:f", [
      [7.008, 51.0001],
      [7.0085, 51.0004],
    ]),
    seg("84:f", [
      [7.0117, 51.00033],
      [7.0123, 51.00033],
    ]),
  ],
};
/** A rival 21 m away but heading 45° off, which the bearing separates cleanly. */
const angled: SpineSubgraph = {
  segments: [
    seg("70:f", [
      [7.0, 51.0],
      [7.02, 51.0],
    ]),
    seg("71:f", [
      [7.01, 51.0002],
      [7.0105, 51.0005],
    ]),
  ],
};
for (const s of [
  ...chain.segments,
  ...parallel.segments,
  ...parallelOtherRef.segments,
  ...midway.segments,
  ...midwayRefless.segments,
  ...masked.segments,
  ...maskedAcross.segments,
  ...angled.segments,
])
  s.lengthM = 700;

describe("bindEvent", () => {
  it("projects only nearby ways while matching a line and measuring its coverage", () => {
    const point = (i: number): geo.LngLat => [8 + i * 0.001, 49];
    const segments = Array.from({ length: 40 }, (_, i) =>
      seg(`${i}:f`, [point(i), point(i + 1)], { lengthM: 73 }),
    );
    const project = vi.spyOn(geo, "projectOntoPolyline");
    try {
      const r = bindEvent(
        {
          id: "corridor",
          type: "closure",
          refs: ["A46"],
          geometry: { type: "LineString", coordinates: [point(0), point(40)] },
        },
        { segments },
      );
      expect(r.status).toBe("exact");
      expect(r.segments.map((s) => s.segmentId)).toEqual(segments.map((s) => s.segmentId));
      expect(r.debug.coverage).toBe(1);
      // Only a few 73 m ways can meet a 40 m radius, even within one grid cell.
      expect(project.mock.calls.length).toBeLessThan(6 * r.debug.samples.length);
    } finally {
      project.mockRestore();
    }
  });

  it.each([
    {
      name: "dateline",
      coordinates: [
        [179.9998, 0],
        [179.99995, 0],
        [-179.99995, 0],
      ],
    },
    {
      name: "pole",
      coordinates: [
        [10, 89.99999],
        [10.001, 89.99999],
        [45, 89.99999],
      ],
    },
  ] satisfies { name: string; coordinates: geo.LngLat[] }[])(
    "counts a sample outside the candidate cells at the $name when measuring path fit",
    ({ coordinates }) => {
      const way = seg("1:f", coordinates.slice(0, 2));
      const r = bindEvent(
        { id: "edge", type: "closure", refs: [], geometry: { type: "LineString", coordinates } },
        { segments: [way] },
        { sampleSpacingM: 500 },
      );
      const samples = r.debug.samples;
      expect(samples.at(-1)?.candidates).toEqual([]);
      expect(r.debug.coverage).toBe(1);
      expect(r.debug.meanOffsetM).toBe(
        samples.reduce((sum, s) => sum + offsetTo(way, s.point), 0) / samples.length,
      );
    },
  );

  it("preserves tied candidates and counts heading vetoes and missed samples in path fit", () => {
    const coordinates: geo.LngLat[] = [
      [0, 0],
      [0.001, 0],
      [0.0005, 0],
      [0.0005, 0.001],
    ];
    const segments = ["2:f", "1:f"].map((id) => seg(id, coordinates.slice(0, 2)));
    const r = bindEvent(
      { id: "turn", type: "closure", refs: [], geometry: { type: "LineString", coordinates } },
      { segments },
      { maxOffsetM: 28, sampleSpacingM: 500 },
    );
    expect(r.debug.samples.map((s) => s.candidates.map((c) => c.segment.segmentId))).toEqual([
      ["2:f", "1:f"],
      ["2:f", "1:f"],
      [],
      [],
    ]);
    expect(r.segments.map((s) => s.segmentId)).toEqual(["2:f"]);
    // The third sample lies on the way but faces back. Only the fourth misses.
    expect(r.debug.coverage).toBe(0.75);
    expect(r.debug.meanOffsetM).toBe(7);
  });

  it("reports a conflicting road right at the offset limit and no candidate just beyond it", () => {
    const way = seg("1:f", [
      [0, 0],
      [0.001, 0],
    ]);
    const coordinates: geo.LngLat[] = [
      [0, 0.0002],
      [0.001, 0.0002],
    ];
    const distance = offsetTo(way, coordinates[0]!);
    const bind = (maxOffsetM: number) =>
      bindEvent(
        {
          id: "limit",
          type: "closure",
          refs: ["B9"],
          geometry: { type: "LineString", coordinates },
        },
        { segments: [way] },
        { maxOffsetM },
      );
    expect(bind(distance)).toMatchObject({ status: "unresolved", reason: "road_mismatch" });
    expect(bind(distance - 0.001)).toMatchObject({ status: "unresolved", reason: "no_candidates" });
  });

  it("binds an eastbound LineString closure to the eastbound carriageway only, with fractions", () => {
    const r = bindEvent(
      toBindInput({
        id: "e1",
        type: "road_closure",
        roads: [{ name: "A46", ref: "A 46" }],
        geometry: {
          type: "LineString",
          coordinates: [
            [6.805, 51.20001],
            [6.815, 51.20001],
            [6.825, 51.20001],
          ],
        },
      }),
      spine,
    );
    expect(r.status).toBe("exact");
    expect(r.directionMode).toBe("single");
    expect(r.segments.map((s) => s.segmentId)).toEqual(["10:f", "11:f", "12:f"]);
    expect(r.segments[0]!.startFraction).toBeCloseTo(0.5, 1);
    expect(r.segments[0]!.endFraction).toBe(1);
    expect(r.segments[2]!.startFraction).toBe(0);
    expect(r.segments[2]!.endFraction).toBeCloseTo(0.5, 1);
  });

  it("binds a westbound line to the westbound carriageway (bearing decides, not distance)", () => {
    const r = bindEvent(
      toBindInput({
        id: "w1",
        type: "roadworks",
        roads: [{ name: "A46", ref: "A 46" }],
        geometry: {
          type: "LineString",
          coordinates: [
            [6.825, 51.20005],
            [6.815, 51.20005],
            [6.805, 51.20005],
          ],
        },
      }),
      spine,
    );
    // The wrong carriageway is the nearer one here, so only the heading can
    // explain the answer.
    const mid: [number, number] = [6.815, 51.20005];
    expect(offsetTo(E[1]!, mid)).toBeLessThan(offsetTo(W[1]!, mid));
    expect(offsetTo(W[1]!, mid)).toBeLessThan(40);
    expect(r.segments.map((s) => s.segmentId)).toEqual(["22:f", "21:f", "20:f"]);
  });

  it("reconstructs the path between DATEX endpoint pairs along the matching ref", () => {
    const r = bindEvent(
      toBindInput({
        id: "mp",
        type: "road_closure",
        roads: [{ name: "A46", ref: "A 46" }],
        geometry: {
          type: "MultiPoint",
          coordinates: [
            [6.802, 51.20001],
            [6.828, 51.20001],
          ],
        },
      }),
      spine,
    );
    expect(r.segments.map((s) => s.segmentId)).toEqual(["10:f", "11:f", "12:f"]);
    expect(["exact", "likely"]).toContain(r.status);
  });

  it.each([
    { from: 0.002, to: 0.008, status: "exact", direction: "f" },
    { from: 0.008, to: 0.002, status: "unresolved", direction: undefined },
  ])(
    "respects same-segment one-way endpoint order: $from → $to",
    ({ from, to, status, direction }) => {
      const r = bindEvent(
        toBindInput({
          id: "same-way",
          type: "road_closure",
          roads: [{ ref: "A46" }],
          geometry: {
            type: "MultiPoint",
            coordinates: [
              [from, 0],
              [to, 0],
            ],
          },
        }),
        {
          segments: [
            seg(
              "10:f",
              [
                [0, 0],
                [0.01, 0],
              ],
              { lengthM: 1112 },
            ),
          ],
        },
      );
      expect(r.status).toBe(status);
      expect(r.segments.map((s) => s.dir)).toEqual(direction ? [direction] : []);
      if (direction) {
        expect(r.segments[0]!.startFraction).toBeCloseTo(0.2);
        expect(r.segments[0]!.endFraction).toBeCloseTo(0.8);
      } else {
        expect(r.reason).toBe("no_path");
      }
    },
  );

  it.each([
    { from: 0.002, to: 0.008, direction: "f" },
    { from: 0.008, to: 0.002, direction: "b" },
  ])(
    "chooses the correct directed twin for same-way endpoints: $from → $to",
    ({ from, to, direction }) => {
      const r = bindEvent(
        toBindInput({
          id: "same-way-twins",
          type: "road_closure",
          roads: [{ ref: "A46" }],
          geometry: {
            type: "MultiPoint",
            coordinates: [
              [from, 0],
              [to, 0],
            ],
          },
        }),
        {
          segments: [
            seg(
              "10:f",
              [
                [0, 0],
                [0.01, 0],
              ],
              { lengthM: 1112 },
            ),
            seg(
              "10:b",
              [
                [0.01, 0],
                [0, 0],
              ],
              { lengthM: 1112 },
            ),
          ],
        },
      );
      expect(r.status).toBe("exact");
      expect(r.directionMode).toBe("single");
      expect(r.segments.map((s) => s.dir)).toEqual([direction]);
    },
  );

  it("treats coincident endpoints as a point without inventing travel direction", () => {
    const r = bindEvent(
      toBindInput({
        id: "coincident",
        type: "road_closure",
        roads: [{ ref: "B9" }],
        geometry: {
          type: "MultiPoint",
          coordinates: [
            [6.815, 51.197],
            [6.815, 51.197],
          ],
        },
      }),
      { segments: B },
    );
    expect(r.directionMode).toBe("both");
    expect(r.segments.map((s) => s.dir).sort()).toEqual(["b", "f"]);
    for (const s of r.segments) expect(s.startFraction).toBe(s.endFraction);
  });

  it("a point on a bidirectional way binds both directions", () => {
    const r = bindEvent(
      toBindInput({
        id: "p",
        type: "accident",
        roads: [{ name: "B9", ref: "B 9" }],
        geometry: { type: "Point", coordinates: [6.815, 51.19701] },
      }),
      spine,
    );
    expect(r.directionMode).toBe("both");
    expect(r.segments.map((s) => s.segmentId).sort()).toEqual(["30:b", "30:f"]);
    expect(r.segments[0]!.startFraction).toBeCloseTo(r.segments[0]!.endFraction, 5);
  });

  it("a point on a dual carriageway is ambiguous with direction unknown", () => {
    const r = bindEvent(
      toBindInput({
        id: "p2",
        type: "hazard",
        roads: [{ name: "A46", ref: "A 46" }],
        geometry: { type: "Point", coordinates: [6.815, 51.20015] },
      }),
      spine,
    );
    expect(r.status).toBe("ambiguous");
    expect(r.directionMode).toBe("unknown");
    expect(r.segments).toHaveLength(1);
    expect(r.confidence).toBeLessThan(0.7);
  });

  it("polygon geometry and area types are not_applicable; far-away events are unresolved", () => {
    expect(
      bindEvent(
        toBindInput({
          id: "poly",
          type: "road_closure",
          geometry: {
            type: "Polygon",
            coordinates: [
              [
                [6.8, 51.2],
                [6.81, 51.2],
                [6.81, 51.21],
                [6.8, 51.2],
              ],
            ],
          },
        }),
        spine,
      ).status,
    ).toBe("not_applicable");
    expect(
      bindEvent(
        toBindInput({
          id: "wx",
          type: "weather_condition",
          geometry: { type: "Point", coordinates: [6.815, 51.2] },
        }),
        spine,
      ).status,
    ).toBe("not_applicable");
    const far = bindEvent(
      toBindInput({
        id: "far",
        type: "road_closure",
        geometry: { type: "Point", coordinates: [7.5, 51.5] },
      }),
      spine,
    );
    expect(far.status).toBe("unresolved");
    expect(far.reason).toBe("no_candidates");
  });

  it("a stated ref mismatch loses to the matching road", () => {
    const r = bindEvent(
      toBindInput({
        id: "ref",
        type: "roadworks",
        roads: [{ name: "B9", ref: "B 9" }],
        geometry: {
          type: "LineString",
          coordinates: [
            [6.805, 51.1972],
            [6.825, 51.1972],
          ],
        },
      }),
      spine,
    );
    // Both roads sit 22 m away with the same class and heading, so the ref is
    // the only thing between them.
    const mid: [number, number] = [6.815, 51.1972];
    expect(offsetTo(B[0]!, mid)).toBeCloseTo(offsetTo(L[0]!, mid), 1);
    expect(offsetTo(L[0]!, mid)).toBeLessThan(40);
    expect(r.segments.every((s) => s.wayId === 30)).toBe(true);
    // A road with another ref is not a competing carriageway, so the loss of
    // the ref term is the whole penalty and the direction stays decided.
    expect(r.debug.ambiguity).toBe(0);
    expect(r.directionMode).toBe("single");
    expect(r.alternativeConfidence).toBeNull();
    expect(r.status).toBe("likely");
    expect(r.confidence).toBeGreaterThan(0.69);
  });

  it("a node shared by two consecutive path segments creates no ambiguity", () => {
    const r = bindEvent(
      toBindInput({
        id: "node",
        type: "road_closure",
        roads: [{ ref: "A 46" }],
        geometry: {
          type: "LineString",
          coordinates: [
            [6.805, 51.20001],
            [6.825, 51.20001],
          ],
        },
      }),
      spine,
    );
    const atNode = r.debug.samples.filter(
      (s) =>
        s.candidates.filter((c) => r.segments.some((x) => x.segmentId === c.segment.segmentId))
          .length > 1,
    );
    expect(atNode.length).toBeGreaterThan(0);
    expect(r.debug.ambiguity).toBe(0);
    expect(r.status).toBe("exact");
    expect(r.alternativeConfidence).toBeNull();
  });

  it("reports alternativeConfidence as ambiguity times confidence", () => {
    const r = bindEvent(
      toBindInput({
        id: "alt",
        type: "hazard",
        roads: [{ ref: "A 46" }],
        geometry: { type: "Point", coordinates: [6.815, 51.20015] },
      }),
      spine,
    );
    expect(r.debug.ambiguity).toBeCloseTo(1, 5);
    expect(r.alternativeConfidence).toBeCloseTo(r.debug.ambiguity! * r.confidence!, 10);
    expect(r.alternativeConfidence).toBeCloseTo(0.69, 5);
  });

  it("scores an endpoint pair on the ends of the winning path, not the best candidates", () => {
    const r = bindEvent(
      toBindInput({
        id: "mp2",
        type: "road_closure",
        roads: [{ ref: "A 46" }],
        geometry: {
          type: "MultiPoint",
          coordinates: [
            [6.802, 51.20001],
            [6.828, 51.20031],
          ],
        },
      }),
      spine,
    );
    // The end point is 1.1 m from the westbound carriageway but 34.5 m from
    // the eastbound one the reconstructed path actually runs along.
    expect(r.segments.map((s) => s.segmentId)).toEqual(["10:f", "11:f", "12:f"]);
    expect(r.debug.meanOffsetM).toBeCloseTo(17.8, 0);
    expect(r.confidence).toBeCloseTo(0.911, 2);
  });

  it("treats the next way of the same carriageway as a continuation, not a rival", () => {
    const r = bindEvent(
      toBindInput({
        id: "adj",
        type: "accident",
        roads: [{ ref: "A 46" }],
        geometry: { type: "Point", coordinates: [7.01, 51.00001] },
      }),
      chain,
    );
    expect(r.debug.samples[0]!.candidates).toHaveLength(2);
    expect(r.directionMode).toBe("single");
    expect(r.debug.ambiguity).toBe(0);
    expect(r.status).toBe("exact");
  });

  it("still calls the opposite carriageway a rival at a node between two ways", () => {
    const r = bindEvent(
      toBindInput({
        id: "adj2",
        type: "accident",
        roads: [{ ref: "A 46" }],
        geometry: { type: "Point", coordinates: [6.81, 51.20001] },
      }),
      spine,
    );
    // Ways 10 and 11 meet here, but the westbound carriageway is 32 m away
    // and shares no node, so the side of the road stays undecided.
    expect(r.directionMode).toBe("unknown");
    expect(r.confidence).toBeLessThanOrEqual(0.69);
  });

  it("a line too short to have a bearing is as undecided as the same point", () => {
    const geometries = [
      {
        type: "LineString" as const,
        coordinates: [
          [6.815, 51.20015],
          [6.8151, 51.20015],
        ],
      },
      { type: "Point" as const, coordinates: [6.815, 51.20015] },
    ];
    for (const geometry of geometries) {
      const r = bindEvent(
        toBindInput({ id: "short", type: "hazard", roads: [{ ref: "A 46" }], geometry }),
        spine,
      );
      expect(r.directionMode).toBe("unknown");
      expect(r.status).toBe("ambiguous");
      expect(r.confidence).toBeLessThanOrEqual(0.69);
    }
  });

  it("leaves the direction unknown when the bearing cannot separate two parallel roads", () => {
    const r = bindEvent(
      toBindInput({
        id: "par",
        type: "roadworks",
        roads: [{ ref: "A 46" }],
        geometry: {
          type: "LineString",
          coordinates: [
            [7.005, 51.00001],
            [7.015, 51.00001],
          ],
        },
      }),
      parallel,
    );
    expect(r.segments.map((s) => s.segmentId)).toEqual(["60:f"]);
    expect(r.directionMode).toBe("unknown");
    expect(r.confidence).toBeLessThanOrEqual(0.69);
  });

  it("counts a second carriageway of the same road as a rival", () => {
    const r = bindEvent(
      toBindInput({
        id: "same-ref",
        type: "roadworks",
        roads: [{ ref: "A 46" }],
        geometry: {
          type: "LineString",
          coordinates: [
            [7.005, 51.00001],
            [7.015, 51.00001],
          ],
        },
      }),
      parallel,
    );
    const mid: [number, number] = [7.01, 51.00001];
    expect(offsetTo(parallel.segments[1]!, mid)).toBeLessThan(40);
    expect(r.debug.ambiguity).toBeGreaterThan(0);
    expect(r.directionMode).toBe("unknown");
  });

  it("does not count a parallel road with another ref as a rival", () => {
    const r = bindEvent(
      toBindInput({
        id: "other-ref",
        type: "roadworks",
        roads: [{ ref: "A 46" }],
        geometry: {
          type: "LineString",
          coordinates: [
            [7.005, 51.00001],
            [7.015, 51.00001],
          ],
        },
      }),
      parallelOtherRef,
    );
    // Same geometry as the fixture above; only the neighbour's ref differs.
    const mid: [number, number] = [7.01, 51.00001];
    expect(offsetTo(parallelOtherRef.segments[1]!, mid)).toBeLessThan(40);
    expect(r.segments.map((s) => s.segmentId)).toEqual(["80:f"]);
    expect(r.debug.ambiguity).toBe(0);
    expect(r.directionMode).toBe("single");
    expect(r.status).toBe("exact");

    // It is the event's own ref that settles this, not the two roads being
    // named differently: drop the ref and the neighbour is a rival again.
    const refless = bindEvent(
      toBindInput({
        id: "other-ref-refless",
        type: "roadworks",
        geometry: {
          type: "LineString",
          coordinates: [
            [7.005, 51.00001],
            [7.015, 51.00001],
          ],
        },
      }),
      parallelOtherRef,
    );
    expect(refless.directionMode).toBe("unknown");
    expect(refless.debug.ambiguity).toBeGreaterThan(0);
  });

  it("leaves the carriageway unknown when the event's ref cannot pick a road", () => {
    const cases = [
      { id: "no-ref", spine: midway, roads: undefined },
      { id: "refless-neighbour", spine: midwayRefless, roads: undefined },
    ];
    for (const c of cases) {
      const r = bindEvent(
        toBindInput({
          id: c.id,
          type: "accident",
          ...(c.roads ? { roads: c.roads } : {}),
          geometry: { type: "Point", coordinates: [7.01, 51.000135] },
        }),
        c.spine,
      );
      const mid: [number, number] = [7.01, 51.000135];
      expect(offsetTo(c.spine.segments[0]!, mid)).toBeCloseTo(
        offsetTo(c.spine.segments[1]!, mid),
        1,
      );
      expect(r.directionMode).toBe("unknown");
      expect(r.status).toBe("ambiguous");
      expect(r.confidence).toBeLessThanOrEqual(0.69);
    }
  });

  it("binds no road the event's stated ref contradicts, however near", () => {
    const r = bindEvent(
      toBindInput({
        id: "unmatched-ref",
        type: "accident",
        roads: [{ ref: "K 12" }],
        geometry: { type: "Point", coordinates: [7.01, 51.000135] },
      }),
      midway,
    );
    expect(r.status).toBe("unresolved");
    expect(r.reason).toBe("road_mismatch");
  });

  describe("street names", () => {
    // A main road and a side street 30 m apart, as at Aachen's Adenauerallee.
    const mainAndSide: SpineSubgraph = {
      segments: [
        seg(
          "80:f",
          [
            [7.0, 51.0],
            [7.02, 51.0],
          ],
          { highway: "primary", ref: null, name: "Adenauerallee" },
        ),
        seg(
          "81:f",
          [
            [7.0, 51.00027],
            [7.02, 51.00027],
          ],
          { highway: "residential", ref: null, name: "Rosenweg" },
        ),
      ],
    };
    const point = (id: string, roads: Array<{ ref?: string; name?: string }>, lat = 51.00003) =>
      toBindInput({
        id,
        type: "roadworks",
        roads,
        geometry: { type: "Point", coordinates: [7.01, lat] },
      });

    it("binds no road a stated street name contradicts, however near", () => {
      const r = bindEvent(point("side", [{ name: "Rosenweg 4" }]), {
        segments: [mainAndSide.segments[0]!],
      });
      expect(r.status).toBe("unresolved");
      expect(r.reason).toBe("road_mismatch");
    });

    it("reads the street from the record's prose where its roads name none", () => {
      const ev = (description: string) =>
        toBindInput({
          id: "prose",
          type: "roadworks",
          roads: [{ name: "G" }],
          text: ["Vollsperrung", description],
          geometry: { type: "Point", coordinates: [7.01, 51.00003] },
        });
      const main = { segments: [mainAndSide.segments[0]!] };
      expect(bindEvent(ev("Vollsperrung des Rosenweg wegen Kanalbau"), main).reason).toBe(
        "road_mismatch",
      );
      expect(bindEvent(ev("Vollsperrung der Adenauerallee"), main).status).not.toBe("unresolved");
      // A road number in the prose may be the detour's: the streets say nothing then.
      expect(
        bindEvent(ev("Vollsperrung des Rosenweg, Umleitung über die B 9"), main).status,
      ).not.toBe("unresolved");
    });

    it("lets the stated name pick between two roads in reach", () => {
      const r = bindEvent(point("named", [{ name: "Rosenweg" }]), mainAndSide);
      expect(r.segments.map((s) => s.segmentId)).toEqual(["81:f"]);
      expect(r.directionMode).not.toBe("unknown");
    });

    it("binds by the stated number, not a route description given as the name", () => {
      const r = bindEvent(point("route", [{ ref: "A 46", name: "Stuttgart-Großbottwar" }]), {
        segments: [
          seg(
            "82:f",
            [
              [7.0, 51.0],
              [7.02, 51.0],
            ],
            { name: "Hansalinie" },
          ),
        ],
      });
      expect(r.segments.map((s) => s.segmentId)).toEqual(["82:f"]);
    });

    it("leaves a road without a name open to a named location", () => {
      const r = bindEvent(point("unnamed-way", [{ name: "Rosenweg" }]), {
        segments: [
          seg(
            "83:f",
            [
              [7.0, 51.0],
              [7.02, 51.0],
            ],
            { ref: null },
          ),
        ],
      });
      expect(r.segments.map((s) => s.segmentId)).toEqual(["83:f"]);
    });
  });

  it("does not let a well-angled rival hide a parallel one", () => {
    const r = bindEvent(
      toBindInput({
        id: "masked",
        type: "roadworks",
        roads: [{ ref: "A 46" }],
        geometry: {
          type: "LineString",
          coordinates: [
            [7.005, 51.00001],
            [7.015, 51.00001],
          ],
        },
      }),
      masked,
    );
    // The 44°-off rival outscores the parallel one, so the strongest rival
    // alone would say the heading decides; the parallel rival says otherwise.
    expect(r.segments.map((s) => s.segmentId)).toEqual(["72:f"]);
    expect(r.directionMode).toBe("unknown");
    expect(r.confidence).toBeLessThanOrEqual(0.69);
  });

  it("does not let the loudest rival at one sample settle the heading for all", () => {
    const r = bindEvent(
      toBindInput({
        id: "masked-across",
        type: "roadworks",
        roads: [{ ref: "A 46" }],
        geometry: {
          type: "LineString",
          coordinates: [
            [7.005, 51.00001],
            [7.015, 51.00001],
          ],
        },
      }),
      maskedAcross,
    );
    // The angled rival wins the ambiguity contest at its own sample; the
    // parallel stub, several samples away, is what actually decides direction.
    expect(r.segments.map((s) => s.segmentId)).toEqual(["82:f"]);
    expect(r.directionMode).toBe("unknown");
    expect(r.confidence).toBeLessThanOrEqual(0.69);
  });

  it("keeps the direction when the chosen road fits the heading 30° better", () => {
    const r = bindEvent(
      toBindInput({
        id: "ang",
        type: "roadworks",
        roads: [{ ref: "A 46" }],
        geometry: {
          type: "LineString",
          coordinates: [
            [7.005, 51.00001],
            [7.015, 51.00001],
          ],
        },
      }),
      angled,
    );
    expect(r.segments.map((s) => s.segmentId)).toEqual(["70:f"]);
    expect(r.debug.ambiguity).toBeGreaterThan(0);
    expect(r.directionMode).toBe("single");
    expect(r.status).toBe("exact");
  });

  it("reports no_path when both endpoints match but nothing connects them", () => {
    const r = bindEvent(
      toBindInput({
        id: "np",
        type: "road_closure",
        geometry: {
          type: "MultiPoint",
          coordinates: [
            [6.805, 51.19701],
            [6.825, 51.20001],
          ],
        },
      }),
      spine,
    );
    expect(r.status).toBe("unresolved");
    expect(r.reason).toBe("no_path");
    expect(r.candidateCount).toBeGreaterThan(0);
    expect(r.segments).toEqual([]);
  });

  it("reports no_candidates for an endpoint pair with nothing in reach", () => {
    const r = bindEvent(
      toBindInput({
        id: "mpfar",
        type: "road_closure",
        geometry: {
          type: "MultiPoint",
          coordinates: [
            [7.5, 51.5],
            [7.6, 51.6],
          ],
        },
      }),
      spine,
    );
    expect(r.status).toBe("unresolved");
    expect(r.reason).toBe("no_candidates");
  });

  it("refuses a subgraph larger than the cap", () => {
    const many: SpineSubgraph = {
      segments: Array.from({ length: 5001 }, (_, i) =>
        seg(`${100000 + i}:f`, [
          [6.8, 51.2],
          [6.81, 51.2],
        ]),
      ),
    };
    const r = bindEvent(
      toBindInput({
        id: "big",
        type: "road_closure",
        geometry: { type: "Point", coordinates: [6.805, 51.2] },
      }),
      many,
    );
    expect(r.status).toBe("unresolved");
    expect(r.reason).toBe("subgraph_too_large");
  });

  it("handles degenerate lines: empty is unresolved, one coordinate is a point", () => {
    const empty = bindEvent(
      toBindInput({
        id: "empty",
        type: "road_closure",
        geometry: { type: "LineString", coordinates: [] },
      }),
      spine,
    );
    expect(empty.status).toBe("unresolved");
    expect(empty.reason).toBe("no_candidates");

    const single = bindEvent(
      toBindInput({
        id: "single",
        type: "accident",
        roads: [{ ref: "B 9" }],
        geometry: { type: "LineString", coordinates: [[6.815, 51.19701]] },
      }),
      spine,
    );
    expect(single.directionMode).toBe("both");
    expect(single.segments.map((s) => s.segmentId).sort()).toEqual(["30:b", "30:f"]);
  });

  it("a refless endpoint pair midway between two equal roads is ambiguous, never likely", () => {
    // Both roads are 15 m away with the same class, ref and heading: the two
    // reconstructed paths score the same, so the winner is a coin flip.
    const r = bindEvent(
      toBindInput({
        id: "coin",
        type: "road_closure",
        geometry: {
          type: "MultiPoint",
          coordinates: [
            [7.005, 51.000135],
            [7.015, 51.000135],
          ],
        },
      }),
      parallel,
    );
    expect(r.debug.ambiguity).toBeCloseTo(1, 5);
    expect(r.confidence).toBeGreaterThanOrEqual(0.7);
    expect(r.status).toBe("ambiguous");
    expect(r.alternativeConfidence).toBeCloseTo(r.confidence!, 10);
  });

  it("an endpoint pair starting just past a node treats the previous way as a continuation", () => {
    // The start is 14 m past the node between ways 10 and 11, so both are
    // start candidates and both yield a path to way 12. The path entered from
    // way 10 covers the same road plus a 14 m stub, which is no rival.
    const r = bindEvent(
      toBindInput({
        id: "cont",
        type: "road_closure",
        roads: [{ ref: "A 46" }],
        geometry: {
          type: "MultiPoint",
          coordinates: [
            [6.8102, 51.20001],
            [6.825, 51.20001],
          ],
        },
      }),
      spine,
    );
    expect(r.debug.samples[0]!.candidates.map((c) => c.segment.segmentId)).toContain("10:f");
    expect(r.segments.map((s) => s.segmentId)).toEqual(["11:f", "12:f"]);
    expect(r.debug.ambiguity).toBeLessThan(0.1);
    expect(r.status).toBe("exact");
  });
});

/**
 * A junction on an eastbound carriageway at lat 51.3: way 100 runs up to the
 * node where the on-ramp 110 merges, way 101 carries the merged traffic (its
 * extra lane the acceleration lane) up to the node where the off-ramp 120
 * leaves, and way 102 runs on. Both ramps are refless `motorway_link`s.
 */
const junction: SpineSubgraph = {
  segments: [
    seg("100:f", [
      [6.9, 51.3],
      [6.91, 51.3],
    ]),
    seg("101:f", [
      [6.91, 51.3],
      [6.92, 51.3],
    ]),
    seg("102:f", [
      [6.92, 51.3],
      [6.93, 51.3],
    ]),
    seg(
      "110:f",
      [
        [6.905, 51.2994],
        [6.908, 51.2998],
        [6.91, 51.3],
      ],
      { highway: "motorway_link", ref: null },
    ),
    seg(
      "120:f",
      [
        [6.92, 51.3],
        [6.922, 51.2998],
        [6.925, 51.2994],
      ],
      { highway: "motorway_link", ref: null },
    ),
  ].map((s) => ({ ...s, lengthM: polylineLengthM(s.coords) })),
};

describe("bindEvent — a location standing for a slip road", () => {
  const line = (id: string, coordinates: [number, number][], slipRoadOnly?: boolean) =>
    toBindInput({
      id,
      type: "closure",
      roads: [{ ref: "A46" }],
      geometry: { type: "LineString", coordinates },
      ...(slipRoadOnly ? { slipRoadOnly } : {}),
    });
  // The on-ramp, drawn on past the merge for 200 m of the acceleration lane.
  const onRamp: [number, number][] = [
    [6.905, 51.2994],
    [6.908, 51.2998],
    [6.91, 51.3],
    [6.913, 51.3],
  ];

  it("keeps the ramp and drops the carriageway the location runs on into", () => {
    const everything = bindEvent(line("entry", onRamp), junction);
    expect(everything.segments.map((s) => s.segmentId)).toEqual(["110:f", "101:f"]);

    const r = bindEvent(line("entry", onRamp, true), junction);
    expect(r.segments.map((s) => s.segmentId)).toEqual(["110:f"]);
    expect(r.segments[0]).toMatchObject({ startFraction: 0, endFraction: 1 });
    expect(r.status).toBe(everything.status);
    expect(r.confidence).toBe(everything.confidence);
    expect(r.directionMode).toBe("single");
  });

  it("drops the carriageway an off-ramp's location starts on", () => {
    const r = bindEvent(
      line(
        "exit",
        [
          [6.915, 51.3],
          [6.92, 51.3],
          [6.922, 51.2998],
          [6.925, 51.2994],
        ],
        true,
      ),
      junction,
    );
    expect(r.segments.map((s) => s.segmentId)).toEqual(["120:f"]);
  });

  it("drops the carriageway between two ramps the location connects", () => {
    const r = bindEvent(
      line(
        "through",
        [
          [6.905, 51.2994],
          [6.908, 51.2998],
          [6.91, 51.3],
          [6.92, 51.3],
          [6.922, 51.2998],
          [6.925, 51.2994],
        ],
        true,
      ),
      junction,
    );
    expect(r.segments.map((s) => s.segmentId)).toEqual(["110:f", "120:f"]);
  });

  it("binds nothing where the path has no slip road, rather than close the carriageway", () => {
    const onCarriageway = bindEvent(
      line(
        "main",
        [
          [6.901, 51.3],
          [6.909, 51.3],
        ],
        true,
      ),
      junction,
    );
    expect(onCarriageway).toMatchObject({
      status: "unresolved",
      reason: "no_slip_road",
      segments: [],
    });
    const point = bindEvent(
      toBindInput({
        id: "point",
        type: "closure",
        roads: [{ ref: "A46" }],
        geometry: { type: "Point", coordinates: [6.915, 51.3] },
        slipRoadOnly: true,
      }),
      junction,
    );
    expect(point).toMatchObject({ status: "unresolved", reason: "no_slip_road" });
  });

  it("leaves a location that binds nothing as it was", () => {
    const r = bindEvent(
      line(
        "far",
        [
          [7.5, 52.0],
          [7.51, 52.0],
        ],
        true,
      ),
      junction,
    );
    expect(r.reason).toBe("no_candidates");
  });

  const stated = (id: string, coordinates: [number, number][], slipRoad?: "exit" | "entry") =>
    toBindInput({
      id,
      type: "closure",
      roads: [{ ref: "A46" }],
      geometry: { type: "LineString", coordinates },
      slipRoadOnly: true,
      ...(slipRoad ? { slipRoad } : {}),
    });
  // On way 101, ending 70 m before the off-ramp 120 leaves (and 210 m after 110 merges).
  const beforeExit: [number, number][] = [
    [6.913, 51.3],
    [6.919, 51.3],
  ];
  // On way 101, starting 70 m after the on-ramp 110 merges (and ending 210 m before 120 leaves).
  const afterEntry: [number, number][] = [
    [6.911, 51.3],
    [6.917, 51.3],
  ];

  it("binds the exit a location stops short of, from its junction", () => {
    const r = bindEvent(stated("exit", beforeExit, "exit"), junction);
    expect(r.segments).toHaveLength(1);
    expect(r.segments[0]).toMatchObject({ segmentId: "120:f", startFraction: 0 });
    // Only the ramp's first metres, so the closure ends before any fork on it.
    const exitM = polylineLengthM(junction.segments.find((s) => s.segmentId === "120:f")!.coords);
    expect(r.segments[0]!.endFraction).toBeCloseTo(30 / exitM, 5);
    expect(r.status).toBe("likely");
    expect(r.confidence).toBeLessThanOrEqual(0.89);
  });

  it("binds the entry a location starts after, from its junction", () => {
    const r = bindEvent(stated("entry", afterEntry, "entry"), junction);
    expect(r.segments).toHaveLength(1);
    expect(r.segments[0]).toMatchObject({ segmentId: "110:f", endFraction: 1 });
    expect(r.status).toBe("likely");
  });

  it("finds no ramp at a junction the location does not say which ramp it closes", () => {
    expect(bindEvent(stated("exit", beforeExit), junction).reason).toBe("no_slip_road");
    // An entry's location is not read for the exit it runs towards, nor the reverse.
    expect(bindEvent(stated("entry", beforeExit, "entry"), junction).reason).toBe("no_slip_road");
    expect(bindEvent(stated("exit", afterEntry, "exit"), junction).reason).toBe("no_slip_road");
  });

  it("finds no ramp beyond its reach, nor one of two", () => {
    const farFromExit = bindEvent(
      stated(
        "far",
        [
          [6.912, 51.3],
          [6.915, 51.3],
        ],
        "exit",
      ),
      junction,
    );
    expect(farFromExit.reason).toBe("no_slip_road");

    const twoExits: SpineSubgraph = {
      segments: [
        ...junction.segments,
        seg(
          "130:f",
          [
            [6.92, 51.3],
            [6.922, 51.3002],
            [6.925, 51.3006],
          ],
          { highway: "motorway_link", ref: null },
        ),
      ].map((s) => ({ ...s, lengthM: polylineLengthM(s.coords) })),
    };
    expect(bindEvent(stated("exit", beforeExit, "exit"), twoExits).reason).toBe("no_slip_road");
  });

  /**
   * An eastbound carriageway (way 200) and its off-ramp 210, which leaves at
   * 7.005 and runs 11 m beside it before it turns away.
   */
  const besideCarriageway: SpineSubgraph = {
    segments: [
      seg("200:f", [
        [7.0, 51.3],
        [7.005, 51.3],
      ]),
      seg("201:f", [
        [7.005, 51.3],
        [7.02, 51.3],
      ]),
      seg(
        "210:f",
        [
          [7.005, 51.3],
          [7.006, 51.2999],
          [7.015, 51.2999],
          [7.02, 51.299],
        ],
        { highway: "motorway_link", ref: null },
      ),
    ].map((s) => ({ ...s, lengthM: polylineLengthM(s.coords) })),
  };

  it("binds a ramp the location is drawn along, though its number keeps the path beside it", () => {
    const alongRamp: [number, number][] = [
      [7.006, 51.2999],
      [7.01, 51.2999],
      [7.014, 51.2999],
    ];
    const everything = bindEvent(
      { ...stated("ramp", alongRamp), slipRoadOnly: false },
      besideCarriageway,
    );
    expect(everything.segments.map((s) => s.segmentId)).toEqual(["201:f"]);

    const r = bindEvent(stated("ramp", alongRamp), besideCarriageway);
    expect(r.segments.map((s) => s.segmentId)).toEqual(["210:f"]);
    expect(["exact", "likely"]).toContain(r.status);
  });

  it("does not bind a ramp beside a location drawn along the carriageway", () => {
    const r = bindEvent(
      stated("main", [
        [7.006, 51.3],
        [7.01, 51.3],
        [7.014, 51.3],
      ]),
      besideCarriageway,
    );
    expect(r.reason).toBe("no_slip_road");
  });
});
