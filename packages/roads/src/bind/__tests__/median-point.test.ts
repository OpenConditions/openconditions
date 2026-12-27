import { join } from "node:path";
import { expect, it } from "vitest";
import { bindEvent } from "../bind-event.js";
import { loadCorpus } from "./corpus-runner.js";

it("keeps the A5 median point ambiguous with both carriageways available for inspection", () => {
  const { input, spine, expected } = loadCorpus(join(import.meta.dirname, "corpus")).find(
    (c) => c.id === "a5-limes-accident-point",
  )!;
  // The text names two cities. Neither the point nor the frozen spine supplies
  // a bearing or a destination tag that identifies one side of the road.
  const result = bindEvent(input, spine);
  expect(result.status).toBe("ambiguous");
  expect(result.directionMode).toBe("unknown");
  expect(result.confidence).toBeLessThan(0.7);
  expect(result.alternativeConfidence).toBeGreaterThan(0);
  const candidates = result.debug.samples[0]!.candidates.map((c) => c.segment.segmentId);
  expect(candidates).toContain(expected.segments![0]!.segmentId);
  expect(candidates).toContain("143309867:f");
});
