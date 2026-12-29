import { describe, expect, it } from "vitest";
import { resolveVild } from "../vild.js";

const reference = (over = {}) => ({
  country: "8",
  table: "6.13",
  version: "A",
  primary: 22370,
  type: "AlertCMethod2Point",
  ...over,
});

describe("official VILD point references", () => {
  it.each([
    ["6.13", "6.13.A"],
    ["6.14", "6.14.A"],
  ])("resolves table %s with the identity and provenance of edition %s", (table, edition) => {
    expect(resolveVild(reference({ table }))).toEqual({
      ok: true,
      geometry: { type: "Point", coordinates: [5.717227, 50.8408564] },
      locationTable: {
        ref: "VILD",
        version: edition,
        license: "CC0-1.0",
        attribution: `Rijkswaterstaat / Nationaal Dataportaal Wegverkeer — VILD ${edition}`,
      },
    });
  });
  it("reads a code that moved between editions from the edition the reference names", () => {
    const at = (table: string) => resolveVild(reference({ table, primary: 1507 }));
    const old = { ok: true, geometry: { coordinates: [4.8382002, 52.3878913] } };
    const current = { ok: true, geometry: { coordinates: [4.8294632, 52.3774634] } };
    expect(at("6.13")).toMatchObject(old);
    expect(at("6.14")).toMatchObject(current);
    expect(at("6.13")).toMatchObject(old);
  });
  it.each([
    ["removed in 6.14.A", 1500, "6.13", "6.14"],
    ["added in 6.14.A", 9846, "6.14", "6.13"],
  ])("never borrows a code %s from the other edition", (_, primary, holds, lacks) => {
    expect(resolveVild(reference({ table: holds, primary }))).toMatchObject({ ok: true });
    expect(resolveVild(reference({ table: lacks, primary }))).toEqual({
      ok: false,
      reason: "unknown-code",
    });
  });
  it.each([
    { country: "D" },
    { country: "NL" },
    { table: "1" },
    { table: "6.13junk" },
    { table: "6.130" },
    { table: "6.140" },
    { table: "6.14.A" },
    { table: "6.12" },
    { table: "6.15" },
    { table: undefined },
  ])("never treats another namespace or malformed table as VILD: %j", (over) => {
    expect(resolveVild(reference(over))).toMatchObject({ ok: false, reason: "no-table" });
  });
});

describe.each(["6.13", "6.14"])("VILD table %s refusals", (table) => {
  it.each(["B", "a", "6.13.A", "6.14.A", "A.bad"])("refuses version %s", (version) => {
    expect(resolveVild(reference({ table, version }))).toEqual({
      ok: false,
      reason: "version-mismatch",
    });
  });
  it("refuses missing versions, unknown codes and unsupported offset/linear methods", () => {
    expect(resolveVild(reference({ table, version: undefined }))).toEqual({
      ok: false,
      reason: "version-missing",
    });
    expect(resolveVild(reference({ table, primary: 999999 }))).toEqual({
      ok: false,
      reason: "unknown-code",
    });
    for (const over of [
      { type: "AlertCMethod4Point" },
      { type: "AlertCMethod2Linear", secondary: 16751 },
      { hasOffsets: true },
      { type: undefined },
    ]) {
      expect(resolveVild(reference({ table, ...over }))).toEqual({
        ok: false,
        reason: "unsupported-reference",
      });
    }
  });
});
