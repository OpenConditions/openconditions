import { spawnSync } from "node:child_process";
import type { SegmentConditionRow } from "@openconditions/core";
import type { Effect } from "@openconditions/model";
import { describe, expect, it } from "vitest";
import { segmentConditionsToJson } from "../segment-conditions.js";
import { flowToSegmentSpeedCsv, segmentConditionsToExclusions } from "../valhalla.js";
import { closure, segmentRow } from "./segment-rows.js";

const at = new Date("2026-09-06T10:00:00Z");
const line = {
  type: "LineString" as const,
  coordinates: [
    [6.8, 51.2],
    [6.801, 51.2],
  ],
};
/** Both directions of way 10, end to end. */
const fullWay = [
  {
    segmentId: "10:f",
    wayId: 10,
    dir: "f" as const,
    startFraction: 0,
    endFraction: 1,
    geometry: line,
  },
  {
    segmentId: "10:b",
    wayId: 10,
    dir: "b" as const,
    startFraction: 0,
    endFraction: 1,
    geometry: line,
  },
];

function exclusions(rows: SegmentConditionRow[]) {
  const projected = segmentConditionsToJson(rows, at, { resolverVersion: "2.0.0" });
  return segmentConditionsToExclusions(projected.conditions, { activeAt: at, evaluatedAt: at });
}

describe("segmentConditionsToExclusions", () => {
  it("does not exclude a road for intermittent stops", () => {
    const stops: Effect = {
      id: "a1/stops",
      v: 1,
      kind: "lane_restriction",
      vehicleImpact: "intermittent_stops",
      applicability: { kind: "all" },
      compliance: "mandatory",
      normalization: "complete",
    };
    const row = segmentRow({ effect: stops, effect_id: stops.id, segments: fullWay });
    expect(
      segmentConditionsToJson([row], at, { resolverVersion: "2.0.0" }).conditions,
    ).toHaveLength(1);
    expect(exclusions([row])).toEqual({
      exclude_locations: [],
      exclude_polygons: [],
      speed_caps: [],
      omitted_closures: [],
    });
  });

  it("requires both full directions on the same way, even with both labels in the evidence", () => {
    const other = fullWay.map((s) => ({ ...s, wayId: 11, segmentId: `11:${s.dir}` }));
    const mixed = segmentRow({ segments: [fullWay[0]!, other[1]!] });
    const { conditions } = segmentConditionsToJson([mixed], at, { resolverVersion: "2.0.0" });
    expect(conditions[0]).toMatchObject({
      routing_evidence: { direction_mode: "both" },
      binding: { direction_mode: "single" },
    });
    expect(exclusions([mixed])).toEqual({
      exclude_locations: [],
      exclude_polygons: [],
      speed_caps: [],
      omitted_closures: [],
    });
    expect(
      exclusions([segmentRow({ segments: [...fullWay, ...other] })]).exclude_locations.length,
    ).toBeGreaterThan(0);
  });

  it("rejects invalid spacing before sampling", () => {
    for (const maxSpacingMeters of [0, -1, Number.NaN, Number.POSITIVE_INFINITY])
      expect(() => segmentConditionsToExclusions([], { maxSpacingMeters })).toThrow(RangeError);
  });

  it("bounds tiny spacing before allocating even with a small output cap", () => {
    const { conditions } = segmentConditionsToJson([segmentRow({ segments: fullWay })], at, {
      resolverVersion: "2.0.0",
    });
    expect(() =>
      segmentConditionsToExclusions(conditions, {
        activeAt: at,
        maxSpacingMeters: Number.MIN_VALUE,
        maxPointsPerClosure: 2,
      }),
    ).toThrow(RangeError);
  });

  it("keeps the spacing boundary and terminal endpoint before applying the separate total cap", () => {
    // At the equator this edge spans 111.195 m, just over two 55 m steps.
    const geometry = {
      type: "LineString" as const,
      coordinates: [
        [0, 0],
        [0.001, 0],
      ],
    };
    const segments = fullWay.map((s) => ({ ...s, geometry }));
    const { conditions } = segmentConditionsToJson([segmentRow({ segments })], at, {
      resolverVersion: "2.0.0",
    });
    const sample = (maxSpacingMeters: number, maxPointsPerClosure = 200, maxTotalPoints = 45) =>
      segmentConditionsToExclusions(conditions, {
        activeAt: at,
        maxSpacingMeters,
        maxPointsPerClosure,
        maxTotalPoints,
      }).exclude_locations.map((p) => p.lon);
    // The way once, not once for each direction, and its middle first.
    expect(sample(56)).toEqual([0.0005, 0, 0.001]);
    expect(sample(55)).toHaveLength(4);
    expect(sample(23, 3)).toEqual([0.0004, 0, 0.001]);
    expect(sample(23, 3, 1)).toEqual([0.0004]);
  });

  it("gives every closure a point before any gets a second, and names those without", () => {
    const along = (way: number, lon: number, metres: number) => {
      const geometry = {
        type: "LineString" as const,
        coordinates: [
          [lon, 51],
          [lon, 51 + metres / 111_195],
        ],
      };
      return segmentRow({
        record_id: `oc:situation:s:${way}`,
        segments: fullWay.map((s) => ({
          ...s,
          wayId: way,
          segmentId: `${way}:${s.dir}`,
          geometry,
        })),
      });
    };
    const bridges = (n: number) => Array.from({ length: n }, (_, i) => along(100 + i, 8 + i, 33));
    const few = exclusions([along(1, 7, 5000), ...bridges(20)]);
    expect(few.exclude_locations).toHaveLength(45);
    for (let i = 0; i < 20; i++) {
      const [point] = few.exclude_locations.filter((p) => p.lon === 8 + i);
      // Its middle: where it ends, an open road may begin.
      expect(point?.lat).toBeCloseTo(51 + 16.5 / 111_195, 6);
    }
    expect(few.omitted_closures).toEqual([]);
    const many = exclusions(bridges(47));
    expect(many.exclude_locations).toHaveLength(45);
    expect(many.omitted_closures).toEqual([
      "oc:situation:s:145#a1/closure",
      "oc:situation:s:146#a1/closure",
    ]);
  });

  it("bounds caller-supplied malformed evidence in the built Valhalla adapter", () => {
    const projected = segmentConditionsToJson([segmentRow({ segments: fullWay })], at, {
      resolverVersion: "2.0.0",
    });
    const child = spawnSync(
      process.execPath,
      [
        "--max-old-space-size=96",
        "--input-type=module",
        "-e",
        `import assert from "node:assert/strict";
       const { segmentConditionsToExclusions } = await import(process.argv[1]);
       const conditions = JSON.parse(process.argv[2]);
       const at = new Date(process.argv[3]);
       const project = () => segmentConditionsToExclusions(conditions, { activeAt: at, evaluatedAt: at });
       assert.ok(project().exclude_locations.length > 0);
       console.log("control passed");
       conditions[0].routing_evidence.source_checked_at = "T".repeat(100000) + "!";
       assert.deepEqual(project(), { exclude_locations: [], exclude_polygons: [], speed_caps: [], omitted_closures: [] });
       console.log("checked");`,
        new URL("../../dist/index.js", import.meta.url).href,
        JSON.stringify(projected.conditions),
        at.toISOString(),
      ],
      { encoding: "utf8", timeout: 2000, maxBuffer: 4096 },
    );
    expect(child.stdout).toContain("control passed");
    expect(child.error).toBeUndefined();
    expect(child.status, child.stderr).toBe(0);
    expect(child.stdout.trim()).toBe("control passed\nchecked");
  });

  it("does not exclude a closure narrower than every car, in one direction or part of a way", () => {
    const trucks = {
      ...closure,
      applicability: { kind: "classes", include: [{ class: "truck" }] },
    };
    const exceptCars = { ...closure, applicability: { kind: "all", except: [{ class: "car" }] } };
    const none = {
      exclude_locations: [],
      exclude_polygons: [],
      speed_caps: [],
      omitted_closures: [],
    };
    expect(exclusions([segmentRow({ segments: fullWay, effect: trucks as Effect })])).toEqual(none);
    expect(exclusions([segmentRow({ segments: fullWay, effect: exceptCars as Effect })])).toEqual(
      none,
    );
    expect(exclusions([segmentRow()])).toEqual(none);
  });

  it("excludes every lane closed as a closure, and no closure off the carriageway", () => {
    const allLanes = {
      ...closure,
      kind: "lane_restriction",
      vehicleImpact: "all_lanes_closed",
    } as unknown as Effect;
    expect(
      exclusions([segmentRow({ segments: fullWay, effect: allLanes })]).exclude_locations.length,
    ).toBeGreaterThan(0);
    const someLanes = { ...allLanes, vehicleImpact: "some_lanes_closed" } as unknown as Effect;
    const cycleway = { ...closure, scope: "cycleway" } as Effect;
    const none = {
      exclude_locations: [],
      exclude_polygons: [],
      speed_caps: [],
      omitted_closures: [],
    };
    expect(exclusions([segmentRow({ segments: fullWay, effect: someLanes })])).toEqual(none);
    expect(exclusions([segmentRow({ segments: fullWay, effect: cycleway })])).toEqual(none);
  });

  // The same table pins the OpenMapX live-traffic writer (data-manager
  // conditions-to-edges): both must close the road for the same applicability.
  const under35t = [
    { dimension: "gross_weight", operator: "lt", value: { value: 3500, unit: "kg" } },
  ];
  it.each([
    ["every vehicle", { kind: "all" }, true],
    ["cars", { kind: "classes", include: [{ class: "car" }] }, true],
    ["motor vehicles", { kind: "classes", include: [{ class: "motor_vehicle" }] }, true],
    [
      "all but emergency services",
      { kind: "all", except: [{ usage: "emergency_services" }] },
      true,
    ],
    ["all but residents", { kind: "all", except: [{ usage: "residents" }] }, true],
    ["all but buses", { kind: "all", except: [{ class: "bus" }] }, true],
    ["all but cars", { kind: "all", except: [{ class: "car" }] }, false],
    ["all but electric vehicles", { kind: "all", except: [{ fuel: "electric" }] }, false],
    ["all but vehicles under 3.5 t", { kind: "all", except: [{ when: under35t }] }, false],
    ["cars under 3.5 t", { kind: "classes", include: [{ class: "car", when: under35t }] }, false],
    ["lorries", { kind: "classes", include: [{ class: "hgv" }] }, false],
  ])("closes the road to cars for a closure of %s", (_, applicability, closes) => {
    const effect = { ...closure, applicability } as Effect;
    const out = exclusions([segmentRow({ segments: fullWay, effect })]);
    expect(out.exclude_locations.length > 0).toBe(closes);
  });

  it("never excludes restriction evidence", () => {
    const unknown = { ...closure, applicability: { kind: "unknown" } } as Effect;
    expect(exclusions([segmentRow({ segments: fullWay, effect: unknown })])).toEqual({
      exclude_locations: [],
      exclude_polygons: [],
      speed_caps: [],
      omitted_closures: [],
    });
  });

  it("caps the speed of each span a mandatory speed limit for cars covers", () => {
    const limit = {
      id: "a1/speed_limit",
      kind: "speed_limit",
      v: 1,
      limit: { value: 60, unit: "km/h" },
      applicability: { kind: "all" },
      compliance: "mandatory",
      normalization: "complete",
    } as Effect;
    const advisory = { ...limit, id: "a1/advisory", advisory: true } as Effect;
    const out = exclusions([
      segmentRow({ effect_id: "a1/speed_limit", effect: limit }),
      segmentRow({ effect_id: "a1/advisory", effect: advisory }),
      segmentRow({
        effect_id: "a1/partial",
        effect: {
          ...limit,
          id: "a1/partial",
          normalization: "partial",
          partialLength: { value: 100, unit: "m" },
        } as Effect,
      }),
    ]);
    expect(out.speed_caps).toEqual([
      { way_id: 10, dir: "f", start_fraction: 0.3, end_fraction: 1, limit_kph: 60 },
    ]);
    expect(out.exclude_locations).toEqual([]);
  });
});

describe("flowToSegmentSpeedCsv", () => {
  it("refuses an oversized annotated CSV without dropping station attribution", () => {
    const rows = [
      {
        fromFraction: 0,
        toFraction: 1,
        shape: null,
        wayId: 500,
        dir: "f",
        currentKph: 50,
        freeFlowKph: 100,
        los: "heavy",
        speedSites: ["999", "1234"],
        speedSource: "nl-ndw-flow",
        refreshedAt: new Date(0),
      },
    ];
    const expected =
      "way_id,dir,current_kph,free_flow_kph,los,from_fraction,to_fraction,shape,speed_sites\n500,f,50,100,heavy,0,1,,nl-ndw-flow:0:1;2";
    const limit = Buffer.byteLength(expected);
    expect(flowToSegmentSpeedCsv(rows, limit)).toBe(expected);
    expect(() => flowToSegmentSpeedCsv(rows, limit - 1)).toThrow(/byte limit/);
  });

  it("emits just the header for no rows", () => {
    expect(flowToSegmentSpeedCsv([])).toBe(
      "way_id,dir,current_kph,free_flow_kph,los,from_fraction,to_fraction,shape",
    );
  });

  it("formats a measured row after the header", () => {
    const csv = flowToSegmentSpeedCsv([
      {
        fromFraction: 0,
        toFraction: 1,
        shape: null,
        wayId: 500,
        dir: "f",
        currentKph: 50,
        freeFlowKph: 100,
        los: "heavy",
      },
    ]);
    const lines = csv.split("\n");
    expect(lines[0]).toBe(
      "way_id,dir,current_kph,free_flow_kph,los,from_fraction,to_fraction,shape",
    );
    expect(lines[1]).toBe("500,f,50,100,heavy,0,1,");
  });

  it("renders null current/free-flow as an empty field, not the string null", () => {
    const csv = flowToSegmentSpeedCsv([
      {
        fromFraction: 0,
        toFraction: 1,
        shape: null,
        wayId: 501,
        dir: "b",
        currentKph: null,
        freeFlowKph: null,
        los: "unknown",
      },
    ]);
    expect(csv.split("\n")[1]).toBe("501,b,,,unknown,0,1,");
  });
});
