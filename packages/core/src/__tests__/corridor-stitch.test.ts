import { describe, expect, it } from "vitest";
import {
  type CorridorAdjacencyEdge,
  type CorridorSegmentNode,
  stitchAnomalousCorridors,
  stitchCorridorGeometry,
} from "../corridor-stitch.js";

function makeNode(
  overrides: Partial<CorridorSegmentNode> & { segmentId: string },
): CorridorSegmentNode {
  return {
    highway: "motorway",
    ref: "A9",
    refTokens: ["A9"],
    lengthM: 1000,
    coordinates: [
      [11.0, 48.0],
      [11.01, 48.0],
    ],
    isActive: true,
    currentKph: 30,
    typicalKph: 100,
    projectedDelaySec: 84,
    congestionTrend: "worsening",
    irregularityCause: "unattributed",
    irregularitySince: "2026-05-05T08:00:00.000Z",
    validUntil: "2026-05-05T09:05:00.000Z",
    holidayAdjusted: false,
    ...overrides,
  };
}

describe("stitchAnomalousCorridors", () => {
  it("stitches a mainline past motorway_link exit and merge ramps without splitting", () => {
    const s1 = makeNode({
      segmentId: "s1",
      coordinates: [
        [11.0, 48.0],
        [11.01, 48.0],
      ],
    });
    const s2 = makeNode({
      segmentId: "s2",
      coordinates: [
        [11.01, 48.0],
        [11.02, 48.0],
      ],
    });
    const ramp = makeNode({
      segmentId: "ramp-exit",
      highway: "motorway_link",
      ref: null,
      refTokens: [],
      isActive: false,
      currentKph: null,
      typicalKph: null,
      projectedDelaySec: 0,
      coordinates: [
        [11.01, 48.0],
        [11.015, 48.01],
      ],
    });

    const edges: CorridorAdjacencyEdge[] = [
      { fromSegmentId: "s1", toSegmentId: "s2", isLinkTransition: false, bearingDeltaDeg: 0 },
      {
        fromSegmentId: "s1",
        toSegmentId: "ramp-exit",
        isLinkTransition: true,
        bearingDeltaDeg: 35,
      },
    ];

    const corridors = stitchAnomalousCorridors("public", [s1, s2, ramp], edges);

    expect(corridors).toHaveLength(1);
    expect(corridors[0]!.corridorId).toBe("public:s2");
    expect(corridors[0]!.headSegmentId).toBe("s2");
    expect(corridors[0]!.segmentIds).toEqual(["s1", "s2"]);
    expect(corridors[0]!.activeSegmentIds).toEqual(["s1", "s2"]);
    expect(corridors[0]!.geometry.type).toBe("LineString");
    expect(corridors[0]!.geometry.coordinates).toHaveLength(3);
  });

  it("bridges a single <=500m unmeasured segment (included in length, 0 delay) and refuses >500m", () => {
    const s1 = makeNode({ segmentId: "s1", lengthM: 1000, projectedDelaySec: 120 });
    const bridgeShort = makeNode({
      segmentId: "b-short",
      lengthM: 400,
      isActive: false,
      currentKph: null,
      typicalKph: null,
      projectedDelaySec: 0,
      congestionTrend: null,
      irregularityCause: null,
      irregularitySince: null,
      validUntil: null,
      coordinates: [
        [11.01, 48.0],
        [11.014, 48.0],
      ],
    });
    const s2 = makeNode({
      segmentId: "s2",
      lengthM: 1000,
      projectedDelaySec: 120,
      coordinates: [
        [11.014, 48.0],
        [11.024, 48.0],
      ],
    });

    const stitched = stitchAnomalousCorridors(
      "operator",
      [s1, bridgeShort, s2],
      [
        {
          fromSegmentId: "s1",
          toSegmentId: "b-short",
          isLinkTransition: false,
          bearingDeltaDeg: 0,
        },
        {
          fromSegmentId: "b-short",
          toSegmentId: "s2",
          isLinkTransition: false,
          bearingDeltaDeg: 0,
        },
      ],
    );

    expect(stitched).toHaveLength(1);
    expect(stitched[0]!.segmentIds).toEqual(["s1", "b-short", "s2"]);
    expect(stitched[0]!.activeSegmentIds).toEqual(["s1", "s2"]);
    expect(stitched[0]!.lengthM).toBe(2400);
    expect(stitched[0]!.projectedDelaySec).toBe(240);

    // Bridge > 500m must NOT merge
    const bridgeLong = { ...bridgeShort, segmentId: "b-long", lengthM: 600 };
    const split = stitchAnomalousCorridors(
      "operator",
      [s1, bridgeLong, s2],
      [
        { fromSegmentId: "s1", toSegmentId: "b-long", isLinkTransition: false, bearingDeltaDeg: 0 },
        { fromSegmentId: "b-long", toSegmentId: "s2", isLinkTransition: false, bearingDeltaDeg: 0 },
      ],
    );
    expect(split).toHaveLength(2);
  });

  it("enforces running refTokens intersection across multi-signed concurrency", () => {
    const s1 = makeNode({ segmentId: "s1", ref: "A1;A2", refTokens: ["A1", "A2"] });
    const s2 = makeNode({ segmentId: "s2", ref: "A2;A3", refTokens: ["A2", "A3"] });
    const s3 = makeNode({ segmentId: "s3", ref: "A3", refTokens: ["A3"] });

    const corridors = stitchAnomalousCorridors(
      "public",
      [s1, s2, s3],
      [
        { fromSegmentId: "s1", toSegmentId: "s2", isLinkTransition: false, bearingDeltaDeg: 0 },
        { fromSegmentId: "s2", toSegmentId: "s3", isLinkTransition: false, bearingDeltaDeg: 0 },
      ],
    );

    // s1 & s2 share A2; s3 only has A3 so running intersection {A2} ∩ {A3} = ∅ -> splits!
    expect(corridors).toHaveLength(2);
    expect(corridors.map((c) => c.segmentIds)).toEqual([["s1", "s2"], ["s3"]]);
  });

  it("preserves downstream head corridorId as an upstream queue grows", () => {
    const s0 = makeNode({ segmentId: "s0" });
    const s1 = makeNode({ segmentId: "s1" });
    const s2 = makeNode({ segmentId: "s2" });

    const before = stitchAnomalousCorridors(
      "public",
      [s1, s2],
      [{ fromSegmentId: "s1", toSegmentId: "s2", isLinkTransition: false, bearingDeltaDeg: 0 }],
    );
    const after = stitchAnomalousCorridors(
      "public",
      [s0, s1, s2],
      [
        { fromSegmentId: "s0", toSegmentId: "s1", isLinkTransition: false, bearingDeltaDeg: 0 },
        { fromSegmentId: "s1", toSegmentId: "s2", isLinkTransition: false, bearingDeltaDeg: 0 },
      ],
    );
    expect(before[0]!.corridorId).toBe("public:s2");
    expect(after[0]!.corridorId).toBe("public:s2");
    expect(after[0]!.segmentIds).toEqual(["s0", "s1", "s2"]);
  });

  it("reports mixed trend when worsening and improving segments disagree and handles 0 km/h floor", () => {
    const s1 = makeNode({
      segmentId: "s1",
      currentKph: 0,
      typicalKph: 100,
      projectedDelaySec: 1164,
      congestionTrend: "worsening",
      irregularityCause: "unattributed",
    });
    const s2 = makeNode({
      segmentId: "s2",
      currentKph: 20,
      typicalKph: 100,
      projectedDelaySec: 144,
      congestionTrend: "improving",
      irregularityCause: "closure_associated",
    });

    const corridors = stitchAnomalousCorridors(
      "public",
      [s1, s2],
      [{ fromSegmentId: "s1", toSegmentId: "s2", isLinkTransition: false, bearingDeltaDeg: 0 }],
    );
    expect(corridors).toHaveLength(1);
    expect(corridors[0]!.congestionTrend).toBe("mixed");
    expect(corridors[0]!.irregularityCause).toBe("closure_associated");
    expect(corridors[0]!.currentKph).toBeGreaterThan(0);
    expect(Number.isFinite(corridors[0]!.currentKph)).toBe(true);
  });

  it("deterministically breaks a pure ring-road cycle", () => {
    const a = makeNode({ segmentId: "ring-a" });
    const b = makeNode({ segmentId: "ring-b" });
    const c = makeNode({ segmentId: "ring-c" });
    const corridors = stitchAnomalousCorridors(
      "public",
      [c, a, b],
      [
        {
          fromSegmentId: "ring-a",
          toSegmentId: "ring-b",
          isLinkTransition: false,
          bearingDeltaDeg: 10,
        },
        {
          fromSegmentId: "ring-b",
          toSegmentId: "ring-c",
          isLinkTransition: false,
          bearingDeltaDeg: 10,
        },
        {
          fromSegmentId: "ring-c",
          toSegmentId: "ring-a",
          isLinkTransition: false,
          bearingDeltaDeg: 10,
        },
      ],
    );
    expect(corridors).toHaveLength(1);
    expect(corridors[0]!.segmentIds).toHaveLength(3);
  });

  it("returns MultiLineString when consecutive segment geometries have a gap", () => {
    const g = stitchCorridorGeometry([
      makeNode({
        segmentId: "a",
        coordinates: [
          [11.0, 48.0],
          [11.01, 48.0],
        ],
      }),
      makeNode({
        segmentId: "b",
        coordinates: [
          [11.02, 48.0],
          [11.03, 48.0],
        ],
      }),
    ]);
    expect(g.type).toBe("MultiLineString");
    expect(g.coordinates).toHaveLength(2);
  });

  it("stops stitching at physical mainline forks when physicalDegrees shows an off-corridor branch", () => {
    const s1 = makeNode({ segmentId: "s1" });
    const s2 = makeNode({ segmentId: "s2" });
    const physicalDegrees = new Map([
      ["s1", { out: 2, in: 0 }], // forks to s2 + another non-link branch
      ["s2", { out: 0, in: 1 }],
    ]);
    const corridors = stitchAnomalousCorridors(
      "public",
      [s1, s2],
      [{ fromSegmentId: "s1", toSegmentId: "s2", isLinkTransition: false, bearingDeltaDeg: 0 }],
      physicalDegrees,
    );
    expect(corridors).toHaveLength(2);
  });

  it("intersects bridge refTokens into runningRefs so A;B -> B bridge -> A;B -> A splits before A", () => {
    const s1 = makeNode({ segmentId: "s1", ref: "A;B", refTokens: ["A", "B"] });
    const bridge = makeNode({
      segmentId: "b",
      ref: "B",
      refTokens: ["B"],
      lengthM: 300,
      isActive: false,
      currentKph: null,
      typicalKph: null,
      projectedDelaySec: 0,
    });
    const s2 = makeNode({ segmentId: "s2", ref: "A;B", refTokens: ["A", "B"] });
    const s3 = makeNode({ segmentId: "s3", ref: "A", refTokens: ["A"] });

    const corridors = stitchAnomalousCorridors(
      "public",
      [s1, bridge, s2, s3],
      [
        { fromSegmentId: "s1", toSegmentId: "b", isLinkTransition: false, bearingDeltaDeg: 0 },
        { fromSegmentId: "b", toSegmentId: "s2", isLinkTransition: false, bearingDeltaDeg: 0 },
        { fromSegmentId: "s2", toSegmentId: "s3", isLinkTransition: false, bearingDeltaDeg: 0 },
      ],
    );
    expect(corridors).toHaveLength(2);
    expect(corridors.map((c) => c.segmentIds)).toEqual([["s1", "b", "s2"], ["s3"]]);
  });

  it("never downgrades corridor severity below its highest constituent segment severity", () => {
    const standstill = makeNode({
      segmentId: "standstill-300m",
      lengthM: 300,
      currentKph: 2,
      typicalKph: 100,
      projectedDelaySec: 350, // delay alone would be 'minor', but constituent is 'severe' standstill
      irregularityLevel: "severe",
    });
    const corridors = stitchAnomalousCorridors("public", [standstill], []);
    expect(corridors).toHaveLength(1);
    expect(corridors[0]!.irregularityLevel).toBe("severe");
  });
});
