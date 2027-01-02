import { describe, expect, it } from "vitest";
import { LICENSES, licenseInfo } from "../catalog/licenses.js";

describe("licence registry", () => {
  it("holds the licences of feeds and of the sources they collect", () => {
    expect(LICENSES).toHaveLength(46);
  });

  it("uses a single identifier for each licence, excluding composite expressions", () => {
    // Licensing validates SPDX terms and custom IDs separately. A registry key is one token.
    const identifier = /^[A-Za-z0-9.+-]+$/;
    for (const { id } of LICENSES) expect(id).toMatch(identifier);
    expect("MIT OR CC0-1.0").not.toMatch(identifier);
    expect(licenseInfo("MIT OR CC0-1.0")).toBeUndefined();
  });

  it("ids are unique and every licence records a url", () => {
    expect(new Set(LICENSES.map((l) => l.id)).size).toBe(LICENSES.length);
    for (const l of LICENSES) expect(l.url).toMatch(/^https:\/\//);
  });

  it("lookup is exact and case-sensitive", () => {
    expect(licenseInfo("CC0-1.0")?.id).toBe("CC0-1.0");
    expect(licenseInfo("cc0-1.0")).toBeUndefined();
    expect(licenseInfo("dl-de/by-2-0")).toBeUndefined();
    expect(licenseInfo("DL-DE-BY-2.0")?.attributionRequired).toBe(true);
  });

  it("NOASSERTION asserts nothing", () => {
    expect(licenseInfo("NOASSERTION")).toMatchObject({
      display: null,
      redistribution: null,
      derivedRedistribution: null,
      commercialUse: null,
      attributionRequired: null,
      retention: null,
      shareAlike: false,
    });
  });

  it("registers the exact New Zealand port with its adaptation and attribution duties", () => {
    expect(licenseInfo("LicenseRef-CC-BY-3.0-NZ")).toMatchObject({
      url: "https://creativecommons.org/licenses/by/3.0/nz/",
      display: true,
      redistribution: true,
      derivedRedistribution: true,
      commercialUse: true,
      attributionRequired: true,
      changeNotice: true,
      retention: true,
      shareAlike: false,
    });
  });

  it("flags share-alike licences", () => {
    expect(
      LICENSES.filter((l) => l.shareAlike)
        .map((l) => l.id)
        .sort(),
    ).toEqual(["CC-BY-SA-3.0-DE", "CC-BY-SA-4.0", "ODbL-1.0"]);
  });
});
