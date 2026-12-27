import { describe, expect, it } from "vitest";
import { deriveSeverity, normaliseSeverity } from "../severity.js";
import type { Severity } from "../types.js";

describe("normaliseSeverity", () => {
  it.each<["open511" | "datex2", string, Severity]>([
    ["open511", "MAJOR", "high"],
    ["open511", "MINOR", "low"],
    ["open511", "MODERATE", "medium"],
    ["open511", "UNKNOWN", "unknown"],
    ["datex2", "lowest", "low"],
    ["datex2", "medium", "medium"],
    ["datex2", "high", "high"],
    ["datex2", "highest", "critical"],
    ["datex2", "none", "none"],
    ["open511", "BOGUS", "unknown"],
  ])("maps %s %s to %s", (format, raw, severity) => {
    expect(normaliseSeverity(raw, { format })).toEqual({ severity, severitySource: "declared" });
  });

  it("reads a token naming an inherited property as unrecognised", () => {
    for (const [raw, format] of [
      ["constructor", "datex2"],
      ["toString", "datex2"],
      ["CONSTRUCTOR", "open511"],
      ["__proto__", "datex2"],
    ] as const) {
      expect(normaliseSeverity(raw, { format }).severity, raw).toBe("unknown");
    }
  });
});

describe("deriveSeverity", () => {
  it("returns high when roadState is closed", () => {
    expect(deriveSeverity({ roadState: "closed" })).toBe("high");
  });

  it("returns medium when some lanes are closed (1 of 3)", () => {
    expect(deriveSeverity({ lanesAffected: { closed: 1, total: 3 } })).toBe("medium");
  });

  it("returns high when all lanes are closed", () => {
    expect(deriveSeverity({ lanesAffected: { closed: 2, total: 2 } })).toBe("high");
  });

  it("returns low when minor lane impact (1 of 4)", () => {
    expect(deriveSeverity({ lanesAffected: { closed: 1, total: 4 } })).toBe("low");
  });

  it("returns unknown when no signal provided", () => {
    expect(deriveSeverity({})).toBe("unknown");
  });

  it("returns medium when roadState is some_lanes_closed", () => {
    expect(deriveSeverity({ roadState: "some_lanes_closed" })).toBe("medium");
  });

  it("returns unknown when roadState is open", () => {
    expect(deriveSeverity({ roadState: "open" })).toBe("unknown");
  });
});
