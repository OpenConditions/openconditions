import { describe, expect, test } from "vitest";
import type { OpenConditionsClient } from "../src/backend/client.js";
import { FeaturePositions, readFeaturePages } from "../src/backend/features/read.js";

type Rec = Record<string, unknown>;

/** A client whose every `/features` read answers `page`. */
const answering = (page: Rec): OpenConditionsClient => ({
  baseUrl: "http://openconditions.test:4100",
  get: async <T>() => page as T,
  getOptional: async <T>() => page as T,
});

const partialOf = async (coverage: Rec | undefined) => {
  const page: Rec = { records: [], ...(coverage !== undefined ? { coverage } : {}) };
  const pages = readFeaturePages(answering(page), {
    bbox: [8, 49, 8.1, 49.1],
    kind: "camera",
    expand: "components,latest",
    pageSize: 100,
    maxBytes: 1_000_000,
    max: 400,
  });
  const read: boolean[] = [];
  for await (const p of pages) read.push(p.partial);
  return read;
};

describe("FeaturePositions", () => {
  test("a survivor loses its old canonical and member ids when its membership changes", () => {
    const positions = new FeaturePositions(1);
    positions.set(["site", "old", "departed", "kept"], [8, 49]);
    positions.set(["site", "new", "kept"], [9, 50]);

    expect(positions.get("old")).toBeUndefined();
    expect(positions.get("departed")).toBeUndefined();
    for (const id of ["site", "new", "kept"]) expect(positions.get(id)).toEqual([9, 50]);

    positions.set(["other"], [10, 51]);
    positions.set(["site"], [11, 52]);
    for (const id of ["old", "departed", "new", "kept"]) {
      expect(positions.get(id)).toBeUndefined();
    }
  });

  test("replacing or evicting the former owner leaves a transferred id with its new owner", () => {
    const positions = new FeaturePositions(2);
    positions.set(["a", "member"], [8, 49]);
    positions.set(["b", "member"], [9, 50]);
    positions.set(["a"], [10, 51]);
    expect(positions.get("member")).toEqual([9, 50]);

    positions.set(["a", "member"], [11, 52]);
    positions.set(["c"], [12, 53]);
    expect(positions.get("b")).toBeUndefined();
    expect(positions.get("member")).toEqual([11, 52]);
  });

  test("setting the same ids again updates the position, ownership and recency", () => {
    const positions = new FeaturePositions(2);
    positions.set(["a", "member"], [8, 49]);
    positions.set(["b", "member"], [9, 50]);
    positions.set(["a", "member"], [10, 51]);
    positions.set(["c"], [11, 52]);

    expect(positions.get("b")).toBeUndefined();
    expect(positions.get("a")).toEqual([10, 51]);
    expect(positions.get("member")).toEqual([10, 51]);
  });
});

describe("the shared feature reader's coverage", () => {
  test("a source missing its configuration is no gap: zooming in or waiting never helps it", async () => {
    const missing = { id: "windy-cameras", complete: false, reason: "missing_configuration" };
    expect(await partialOf({ partial: false, sources: [missing] })).toEqual([false]);
    // Without the summary flag the entries decide, by the same rule.
    expect(await partialOf({ sources: [missing] })).toEqual([false]);
  });

  test("a source that could answer and fell short makes the page partial", async () => {
    const missing = { id: "windy-cameras", complete: false, reason: "missing_configuration" };
    const limited = { id: "osm-cameras", complete: false, reason: "limited" };
    expect(await partialOf({ partial: true, sources: [missing, limited] })).toEqual([true]);
    expect(await partialOf({ sources: [missing, limited] })).toEqual([true]);
    expect(await partialOf(undefined)).toEqual([false]);
  });
});
