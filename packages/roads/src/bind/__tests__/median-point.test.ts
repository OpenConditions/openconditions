import { join } from "node:path";
import { expect, it } from "vitest";
import { bindEvent } from "../bind-event.js";
import type { BindInput, SpineSubgraph } from "../types.js";
import { loadCorpus } from "./corpus-runner.js";

const { input, spine } = loadCorpus(join(import.meta.dirname, "corpus")).find(
  (c) => c.id === "a5-limes-accident-point",
)!;

it.each([
  ["Frankfurt -> Kassel", "143309864:f"],
  ["Kassel → Frankfurt", "143309867:f"],
  ["Frankfurt -> unknown", "143309867:f"],
  ["Frankfurt -> Kassel -> Hamburg", "143309867:f"],
  ["München -> Stuttgart", "143309867:f"],
])("ranks the A5 median point for %s without asserting a route", (direction, expected) => {
  const result = bindEvent({ ...input, direction }, spine);
  expect(result.segments.map((s) => s.segmentId)).toEqual([expected]);
  expect(result.status).toBe("ambiguous");
  expect(result.directionMode).toBe("unknown");
  expect(result.confidence).toBeLessThan(0.7);
  expect(result.alternativeConfidence).toBeGreaterThan(0);
  const candidates = result.debug.samples[0]!.candidates.map((c) => c.segment.segmentId);
  expect(candidates).toContain("143309864:f");
  expect(candidates).toContain("143309867:f");
});

it("uses the directed local tangent only for close rivals on the same motorway", () => {
  const event: BindInput = {
    id: "incident",
    type: "incident",
    refs: ["A8"],
    direction: "München -> Stuttgart",
    geometry: { type: "Point", coordinates: [10.5, 48.45] },
  };
  const common = { highway: "motorway", ref: "A 8", lengthM: 1500, dir: "f" } as const;
  const graph: SpineSubgraph = {
    segments: [
      {
        ...common,
        segmentId: "1:f",
        wayId: 1,
        coords: [
          [10.49, 48.44995],
          [10.51, 48.44995],
        ],
      },
      {
        ...common,
        segmentId: "2:f",
        wayId: 2,
        coords: [
          [10.51, 48.45006],
          [10.49, 48.45006],
        ],
      },
    ],
  };
  const pick = (over: Partial<BindInput>) =>
    bindEvent({ ...event, ...over }, graph).segments[0]?.wayId;
  expect(pick({})).toBe(2);
  expect(pick({ direction: "Stuttgart -> München" })).toBe(1);
  expect(pick({ travel: { kind: "heading", bearingDeg: 90 } })).toBe(1);
  expect(pick({ direction: "no arrow", travel: { kind: "heading", bearingDeg: 270 } })).toBe(2);
  expect(pick({ refs: [] })).toBe(1);
  expect(pick({ geometry: { type: "Point", coordinates: [10.5, 48.44986] } })).toBe(1);
  graph.segments[1]!.highway = "motorway_link";
  expect(pick({})).toBe(1);
});
