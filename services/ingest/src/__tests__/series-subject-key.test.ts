import { expect, it } from "vitest";
import { subjectKeyOf } from "../api/route-context.js";

it("keeps a feature ending in #B distinct from component B of another feature", () => {
  const id = "oc:feature:site:A#B";
  const key = subjectKeyOf(id, undefined);
  expect(key).not.toBe(subjectKeyOf("oc:feature:site:A", "B"));
  expect(subjectKeyOf(key, undefined)).toBe(key);
  expect(subjectKeyOf(id, "C")).toBe(`${key}#C`);
});
