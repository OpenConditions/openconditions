import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ROADS_SITUATION_KINDS } from "@openconditions/model-roads";
import { describe, expect, it, vi } from "vitest";
import * as binder from "../bind-event.js";
import { type CorpusMetrics, evaluateCorpus, loadCorpus } from "./corpus-runner.js";

const DIR = join(import.meta.dirname, "corpus");
const thresholds = JSON.parse(
  readFileSync(join(DIR, "thresholds.json"), "utf8"),
) as Partial<CorpusMetrics>;
const cases = loadCorpus(DIR);
const { metrics, perCase } = evaluateCorpus(cases);
const knownResolverBug = new Map(cases.map((c) => [c.id, c.expected.knownResolverBug]));

describe("binding corpus", () => {
  it("ignores unrelated directories but fails if a case loses its expectation", () => {
    const root = mkdtempSync(join(tmpdir(), "roads-corpus-"));
    try {
      const dir = join(root, "incomplete");
      mkdirSync(dir);
      expect(loadCorpus(root)).toEqual([]);
      writeFileSync(join(dir, "event.json"), "{}");
      writeFileSync(join(dir, "spine.json"), "{}");
      expect(() => loadCorpus(root)).toThrow(/incomplete.*expected\.json/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("rejects non-finite and missing fractions on segments with expected bounds", () => {
    const sample = cases.find((c) => c.id === "b14-backnang-short")!;
    const result = binder.bindEvent(sample.input, sample.spine);
    const segment = result.segments.find((s) => s.segmentId === "221258507:f")!;
    segment.startFraction = Number.NaN;
    Reflect.deleteProperty(segment, "endFraction");
    const bind = vi.spyOn(binder, "bindEvent").mockReturnValueOnce(result);
    try {
      const [evaluated] = evaluateCorpus([sample]).perCase;
      expect(evaluated!.problems).toEqual([
        expect.stringContaining("221258507:f start"),
        expect.stringContaining("221258507:f end"),
      ]);
    } finally {
      bind.mockRestore();
    }
  });

  it("has the minimum number of cases", () => {
    expect(cases.length).toBeGreaterThanOrEqual(25);
  });

  it("names each case's situation kind as the binder is given it", () => {
    const kinds = new Set<string>(ROADS_SITUATION_KINDS.map((k) => k.code));
    expect(cases.filter((c) => !kinds.has(c.input.type)).map((c) => c.id)).toEqual([]);
  });

  for (const c of perCase.filter((p) => !knownResolverBug.get(p.id))) {
    it(`case ${c.id}`, () => {
      expect(c.ok, c.problems.join("; ")).toBe(true);
    });
  }

  // Cases whose expectation is hand-verified ground truth the resolver does not
  // yet reproduce. Asserting they still fail means fixing the resolver turns
  // these red until the marker is removed from expected.json.
  const known = perCase.filter((p) => knownResolverBug.get(p.id));
  if (known.length > 0) {
    it.each(known.map((c) => [c.id] as const))("known resolver bug: %s", (id) => {
      const c = perCase.find((p) => p.id === id)!;
      expect(
        c.ok,
        `${id} now matches its expectation — remove knownResolverBug from its expected.json`,
      ).toBe(false);
    });
  }

  it.each([
    ["statusAccuracy", true],
    ["segmentPrecision", true],
    ["segmentRecall", true],
    ["wrongDirectionRate", false],
  ] as const)("%s meets its threshold and the threshold is current", (key, higherIsBetter) => {
    const min = thresholds[key];
    expect(min, `${key} missing in thresholds.json`).toBeTypeOf("number");
    const v = metrics[key];
    if (higherIsBetter) {
      expect(v).toBeGreaterThanOrEqual(min!);
      expect(
        v - min!,
        `${key} improved to ${v.toFixed(3)}; raise thresholds.json`,
      ).toBeLessThanOrEqual(0.05);
    } else {
      expect(v).toBeLessThanOrEqual(min!);
      expect(
        min! - v,
        `${key} improved to ${v.toFixed(3)}; lower thresholds.json`,
      ).toBeLessThanOrEqual(0.05);
    }
  });
});
