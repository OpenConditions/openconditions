import { afterEach, describe, expect, it, vi } from "vitest";
import { isKnownTimeZone } from "../schedule/wall-clock.js";

describe("isKnownTimeZone", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("reuses successful checks and still consults Intl for invalid names", () => {
    const formatters = vi.spyOn(Intl, "DateTimeFormat");
    for (const zone of ["europe/BERLIN", "+03:45"]) {
      expect(isKnownTimeZone(zone)).toBe(true);
      expect(isKnownTimeZone(zone)).toBe(true);
    }
    expect(formatters).toHaveBeenCalledTimes(2);

    expect(isKnownTimeZone("Nowhere/Atlantis")).toBe(false);
    expect(isKnownTimeZone("Nowhere/Atlantis")).toBe(false);
    expect(formatters).toHaveBeenCalledTimes(4);
  });

  it("defers oversized names to Intl without retaining even a successful result", () => {
    const longName = "UTC".repeat(4096);
    const formatter = new Intl.DateTimeFormat("en-US", { timeZone: "UTC" });
    function acceptLongName() {
      return formatter;
    }
    vi.spyOn(Intl, "DateTimeFormat").mockImplementationOnce(acceptLongName);
    expect(isKnownTimeZone(longName)).toBe(true);
    expect(isKnownTimeZone(longName)).toBe(false);
  });

  it("rechecks older entries once distinct valid names fill the cache", () => {
    expect(isKnownTimeZone("UTC")).toBe(true);
    for (const zone of Intl.supportedValuesOf("timeZone").slice(0, 64)) {
      expect(isKnownTimeZone(zone)).toBe(true);
    }
    const formatters = vi.spyOn(Intl, "DateTimeFormat");
    expect(isKnownTimeZone("UTC")).toBe(true);
    expect(isKnownTimeZone("UTC")).toBe(true);
    expect(formatters).toHaveBeenCalledTimes(1);
  });

  it("lets Intl coerce non-string inputs on every call from JavaScript", () => {
    let name = "UTC";
    const input = { toString: () => name } as unknown as string;
    expect(isKnownTimeZone(input)).toBe(true);
    name = "Nowhere/Atlantis";
    expect(isKnownTimeZone(input)).toBe(false);
  });
});
