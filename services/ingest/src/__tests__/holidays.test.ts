import { describe, expect, it } from "vitest";
import {
  getHolidayDatesInRange,
  HOLIDAY_DATASET_META,
  holidayCalendarFingerprint,
  isFractionalHourTimezone,
  isPublicHoliday,
  isSupportedHolidayDate,
  localTimeInTimezone,
  nextLocalHourValidUntil,
  parseHolidayOverrides,
  resolveHolidayJurisdiction,
} from "../pipeline/holidays/index.js";

describe("MIT holiday calendar dataset & lookup", () => {
  it("exposes MIT metadata and covers 2024-2035", () => {
    expect(HOLIDAY_DATASET_META.license).toBe("MIT");
    expect(HOLIDAY_DATASET_META.upstream).toBe("vacanza/holidays");
    expect(HOLIDAY_DATASET_META.yearRange).toEqual([2024, 2035]);
    expect(HOLIDAY_DATASET_META.observed).toBe(true);
  });

  it("includes Hong Kong general holidays like Good Friday 2026", () => {
    const key = resolveHolidayJurisdiction({ country: "HK" });
    expect(key).toBe("HK");
    expect(isPublicHoliday(key, "2026-04-03")).toBe(true); // Good Friday
    expect(isPublicHoliday(key, "2026-04-06")).toBe(true); // Easter Monday
    expect(isPublicHoliday(key, "2026-05-05")).toBe(false);
  });

  it("resolves subdivisions for federal countries and falls back to country when missing", () => {
    expect(resolveHolidayJurisdiction({ country: "DE", subdivision: "BY" })).toBe("DE-BY");
    expect(resolveHolidayJurisdiction({ country: "DE", subdivision: "DE-BY" })).toBe("DE-BY");
    expect(resolveHolidayJurisdiction({ country: "DE", subdivision: "XX" })).toBe("DE");
    // Corpus Christi 2026-06-04 is a Bavaria holiday, not nationwide DE
    expect(isPublicHoliday("DE-BY", "2026-06-04")).toBe(true);
    expect(isPublicHoliday("DE", "2026-06-04")).toBe(false);
  });

  it("includes observed US holiday shifts (July 3, 2026 for Saturday July 4)", () => {
    expect(isPublicHoliday("US", "2026-07-03")).toBe(true);
    expect(isPublicHoliday("US", "2026-07-04")).toBe(true);
  });

  it("fails closed for unknown jurisdictions and out-of-range years", () => {
    expect(resolveHolidayJurisdiction({ country: "ZZ" })).toBeNull();
    expect(isPublicHoliday(null, "2026-01-01")).toBe(false);
    expect(isPublicHoliday("UNKNOWN", "2026-01-01")).toBe(false);
    expect(isSupportedHolidayDate("2023-12-31")).toBe(false);
    expect(isSupportedHolidayDate("2036-01-01")).toBe(false);
    expect(isPublicHoliday("US", "2036-01-01")).toBe(false);
  });

  it("returns sorted range slices for SQL holiday exclusion CTEs", () => {
    const dec = getHolidayDatesInRange("US", "2026-12-01", "2026-12-31");
    expect(dec).toContain("2026-12-25");
    expect(dec.every((d) => d >= "2026-12-01" && d <= "2026-12-31")).toBe(true);
  });

  it("parses OPENCONDITIONS_HOLIDAY_OVERRIDES safely without breaking on bad entries", () => {
    const warnings: string[] = [];
    const fromCsv = parseHolidayOverrides(
      "de-by=DE-BY, bad-entry, unknown-src=NOPE-99, my-src=gb-sct",
      (m) => warnings.push(m),
    );
    expect(fromCsv.get("de-by")).toBe("DE-BY");
    expect(fromCsv.get("my-src")).toBe("GB-SCT");
    expect(fromCsv.has("unknown-src")).toBe(false);
    expect(warnings.length).toBe(2);

    const fromJson = parseHolidayOverrides('{"de-by":"DE-BY","bad":"ZZ"}');
    expect(fromJson.get("de-by")).toBe("DE-BY");
    expect(fromJson.has("bad")).toBe(false);

    // Override beats country/subdivision
    expect(
      resolveHolidayJurisdiction({
        country: "DE",
        subdivision: "NW",
        source: "my-src",
        overrides: fromCsv,
      }),
    ).toBe("GB-SCT");

    // Fingerprint changes when overrides change
    expect(holidayCalendarFingerprint(fromCsv)).not.toBe(holidayCalendarFingerprint());
  });

  it("detects fractional-hour timezones and computes local-hour validUntil with grace", () => {
    const probe = new Date("2026-05-05T08:17:30Z");
    expect(isFractionalHourTimezone("Europe/Berlin", probe)).toBe(false);
    expect(isFractionalHourTimezone("America/New_York", probe)).toBe(false);
    expect(isFractionalHourTimezone("Asia/Kolkata", probe)).toBe(true);
    expect(isFractionalHourTimezone("Australia/Adelaide", probe)).toBe(true);
    expect(isFractionalHourTimezone("Invalid/Zone", probe)).toBe(true);

    const berlin = localTimeInTimezone(probe, "Europe/Berlin");
    expect(berlin).not.toBeNull();
    expect(berlin!.localDate).toBe("2026-05-05");
    expect(berlin!.dow).toBe(2); // Tuesday
    expect(berlin!.hour).toBe(10); // CEST = UTC+2
    expect(berlin!.minute).toBe(17);

    // Next local hour boundary is 09:00:00Z + 5 min grace = 09:05:00Z
    const validUntil = nextLocalHourValidUntil(probe, "Europe/Berlin");
    expect(validUntil.toISOString()).toBe("2026-05-05T09:05:00.000Z");
  });
});
