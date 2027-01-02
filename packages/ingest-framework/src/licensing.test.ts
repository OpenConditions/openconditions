import { Licensing } from "@openconditions/model";
import { describe, expect, it } from "vitest";
import { DCAT_AP_DE_LICENSES } from "./catalog/dcat-ap-de.js";
import { LICENSES } from "./catalog/licenses.js";
import { captureLicensing, licenseStanding, listedLicense, reusableLicense } from "./licensing.js";
import { reviewedAttributionPolicy } from "./reviewed-attribution-policies.js";

describe("captured licence bindings", () => {
  it("captures every curated licence without changing semantic policy IDs", () => {
    for (const info of LICENSES) {
      const captured = captureLicensing({ id: "example", license: info.id });
      expect(Licensing.safeParse(captured).success).toBe(true);
      const [binding] = captured.bindings;
      expect(binding).toBeDefined();
      if (!binding) continue;
      const grant = binding.license;
      if (info.id.startsWith("LicenseRef-"))
        expect(grant).toMatchObject({ kind: "custom", name: info.name, id: info.id });
      else if (info.id !== "NOASSERTION")
        expect(grant).toMatchObject({ kind: "spdx", expression: info.id });
    }
  });
  it("retains the exact notice and leaves unknown grants unresolved", () => {
    expect(
      captureLicensing({
        id: "example",
        license: "Unknown provider terms",
        terms: { notice: "© Author" },
      }),
    ).toMatchObject({
      version: 1,
      bindings: [
        {
          license: { kind: "unknown", raw: "Unknown provider terms" },
          notice: "© Author",
        },
      ],
    });
  });
  it("keeps the reviewer's note out of the credit", () => {
    const feed = {
      id: "example",
      license: "CC-BY-4.0",
      terms: { note: "Licence review: offer 123 states CC BY 4.0", notice: "© Author" },
    };
    const [binding] = captureLicensing(feed).bindings;
    expect(binding).toBeDefined();
    if (!binding) return;
    expect(binding.conditions).toBeUndefined();
    expect(JSON.stringify(binding)).not.toContain("offer 123");
  });
});

it("rejects credential-bearing attribution URLs at the portable boundary", () => {
  for (const url of [
    "https://user:password@example.test/terms",
    "https://example.test/terms?api_key=private",
    "https://example.test/terms?X-Amz-Signature=private",
  ]) {
    expect(
      Licensing.safeParse({
        version: 1,
        bindings: [{ scope: "data", subject: "Dataset", license: { kind: "unknown", url } }],
      }).success,
    ).toBe(false);
  }
  expect(
    Licensing.safeParse({
      version: 1,
      bindings: [
        {
          scope: "data",
          subject: "Dataset",
          license: { kind: "unknown", url: "https://example.test/terms?lang=en" },
        },
      ],
    }).success,
  ).toBe(true);
});

it("captures a feed's reviewed placement without changing its policy licence", () => {
  const attributionPolicy = {
    placement: "visible",
    surfaces: ["map", "image"],
    basis: "provider-terms",
    reviewedAt: "2026-10-14",
    evidenceUrls: ["https://example.test/terms"],
    reason: "Retain linked provider credit",
    compactText: '<a href="https://example.test/">Provider</a>',
  } as const;
  const captured = captureLicensing({ id: "example", license: "CC-BY-4.0", attributionPolicy });
  const [binding] = captured.bindings;
  expect(binding).toBeDefined();
  if (!binding) return;
  expect(binding.attribution).toEqual(attributionPolicy);
  expect(binding.attribution).not.toBe(attributionPolicy);
  expect(binding.license).toMatchObject({ kind: "spdx", expression: "CC-BY-4.0" });
});

it("does not treat prototype names as reviewed custom licences", () => {
  for (const id of ["__proto__", "constructor", "toString"])
    expect(reviewedAttributionPolicy(id)).toBeUndefined();
});

it("credits a resource under its own licence or notice beside the feed", () => {
  const captured = captureLicensing({
    id: "xx-example-charging",
    name: "Example",
    license: "CC-BY-4.0",
    endpoints: {
      main: {},
      tariffs: { terms: { license: "ODbL-1.0", notice: "Contains tariff data." } },
      status: { terms: { notice: "Live states are indicative." } },
    },
  });
  expect(captured.bindings).toMatchObject([
    { subject: "Example", license: { expression: "CC-BY-4.0" } },
    {
      subject: "Example (tariffs)",
      license: { expression: "ODbL-1.0" },
      notice: "Contains tariff data.",
    },
    {
      subject: "Example (status)",
      license: { expression: "CC-BY-4.0" },
      notice: "Live states are indicative.",
    },
  ]);
  expect(captured.declarations?.map((d) => d.text)).toEqual(["CC-BY-4.0", "ODbL-1.0"]);
});

it.each([
  ["CC-BY-4.0", "CC-BY-4.0"],
  ["CC BY 4.0", "CC-BY-4.0"],
  ["Licensed under Creative Commons Attribution 4.0 International (CC BY 4.0)", "CC-BY-4.0"],
  ["Creative Commons Namensnennung - 4.0 International (CC-BY 4.0)", "CC-BY-4.0"],
  ["http://creativecommons.org/licenses/by/4.0/deed.de", "CC-BY-4.0"],
  ["CC BY SA 4.0", "CC-BY-SA-4.0"],
  ["CC-0", "CC0-1.0"],
  ["Datenlizenz Deutschland \u2013 Namensnennung \u2013 Version 2.0", "DL-DE-BY-2.0"],
  ["Datenlizenz Deutschland - Zero - Version 2.0", "DL-DE-ZERO-2.0"],
  ["Datenlizenz Deutschland Namensnennung 2.0", "DL-DE-BY-2.0"],
  ["Datenlizenz Deutschland \u2013 Namensnennung \u2013 Version 1.0", "LicenseRef-DL-DE-BY-1.0"],
  ["CC 0 1.0", "CC0-1.0"],
  [
    "Open Government Licence https://www.nationalarchives.gov.uk/doc/open-government-licence/version/3/",
    "OGL-UK-3.0",
  ],
  ["Open Government Licence v3.0", "OGL-UK-3.0"],
  ["open government licence \u2013 canada", "OGL-Canada-2.0"],
  ["Licence Ouverte / Open Licence 2.0 (Etalab)", "etalab-2.0"],
  ["Licence Ouverte 2.0", "etalab-2.0"],
  ["Licence Ouverte / Open Licence version 1.0", "LicenseRef-Licence-Ouverte-1.0"],
])("knows the licence written %j", (written, id) => {
  expect(reusableLicense(written)?.id).toBe(id);
});

it.each([
  undefined,
  "",
  "NOASSERTION",
  "constructor",
  "Open data",
  // Another version or none, and terms its words say more of.
  "CC BY 3.0",
  "Open Government Licence",
  "Open Government Licence v1.0",
  "Licence Ouverte",
  "Open Government Licence v3.0, except for the logos",
  "Rights not verified",
  "CC BY-NC 4.0",
  "CC BY 4.0, not for commercial use",
  "Licensed under Attribution-NonCommercial-ShareAlike 3.0 : http://creativecommons.org/licenses/by-nc-sa/3.0/",
  "https://creativecommons.org/licenses/by-nc/4.0/",
  // Known, and sold by permission only.
  "LicenseRef-opendata-swiss-terms-by-ask",
  "opendata.swiss terms of use: open use, must provide the source, commercial use by permission",
])("clears nothing under %j", (written) => {
  expect(reusableLicense(written)).toBeUndefined();
});

describe("a licence in a sentence of its own", () => {
  const standing = (written: string) => {
    const read = licenseStanding(written);
    return typeof read === "object" ? read.id : read;
  };
  it.each([
    ["Licensed under CC0 by data sharing agreement", "CC0-1.0"],
    ["Licensed under CC0  by data sharing agreement", "CC0-1.0"],
    [
      "NOBIL by Enova is licensed under a Creative Commons Attribution 4.0 International (CC BY 4.0) License.",
      "CC-BY-4.0",
    ],
    ["Provided by Bundesnetzagentur.de under the CC-BY 4.0 license", "CC-BY-4.0"],
    [
      "Contains public sector information licensed under the Open Government Licence v2.0.",
      "OGL-UK-2.0",
    ],
    [
      "Contains public sector information licensed under the Open Government Licence v3.0.",
      "OGL-UK-3.0",
    ],
    ["http://creativecommons.org/licenses/by/3.0", "CC-BY-3.0"],
  ])("reads %s as %s", (written, id) => {
    expect(standing(written)).toBe(id);
  });

  it.each([
    "Photos are licensed under CC0 by data sharing agreement",
    "Not licensed under CC0 by data sharing agreement",
    "Only stations before 2020 are provided by Bundesnetzagentur.de under the CC-BY 4.0 license",
    "Contains public sector information",
    "Public Data redistributed by agreement",
    "General public data",
    "CC-BY",
  ])("does not guess from: %s", (written) => {
    expect(standing(written)).toBe("unknown");
  });
});

it("tells a source that names no licence from one listed without saying so", () => {
  const PAGE = "https://creativecommons.org/licenses/by";
  expect(["", " ", null].map((stated) => listedLicense(stated))).toEqual(["none", "none", "none"]);
  expect([undefined, 4, {}].map((stated) => listedLicense(stated, `${PAGE}/4.0/`))).toEqual([
    "unknown",
    "unknown",
    "unknown",
  ]);
  expect(listedLicense(undefined, `${PAGE}-nc/4.0/`)).toBe("restricted");
  expect(listedLicense(null, `${PAGE}/4.0/`)).toMatchObject({ id: "CC-BY-4.0" });
});

describe("the licences of DCAT-AP.de", () => {
  const PAGE = "http://dcat-ap.de/def/licenses/";
  const standing = (written: string | undefined, page?: string) => {
    const read = licenseStanding(written, page);
    return typeof read === "object" ? read.id : read;
  };
  const byCodeAndPage = (code: string) => [
    standing(code),
    standing(`${PAGE}${code}`),
    standing(code, `${PAGE}${code}`),
    standing("Offene Daten", `https://www.dcat-ap.de/def/licenses/${code}`),
  ];

  it.each([
    ["cc-zero", "CC0-1.0"],
    ["cc-by/4.0", "CC-BY-4.0"],
    ["cc-by-de/3.0", "CC-BY-3.0-DE"],
    ["cc-by-sa/4.0", "CC-BY-SA-4.0"],
    ["cc-by-sa-de/3.0", "CC-BY-SA-3.0-DE"],
    ["dl-by-de/1.0", "LicenseRef-DL-DE-BY-1.0"],
    ["dl-by-de/2.0", "DL-DE-BY-2.0"],
    ["dl-zero-de/2.0", "DL-DE-ZERO-2.0"],
    ["geoNutz/20130319", "LicenseRef-GeoNutzV"],
    ["odbl", "ODbL-1.0"],
    ["odby", "ODC-By-1.0"],
    ["odcpddl", "PDDL-1.0"],
  ])("reads %s as %s, by its code and by its page", (code, id) => {
    expect(new Set(byCodeAndPage(code))).toEqual(new Set([id]));
  });

  it.each([
    "cc-by-nc",
    "cc-by-nc-de/3.0",
    "cc-by-nc/4.0",
    "cc-by-nd",
    "cc-by-nd/3.0",
    "cc-by-nd/4.0",
    "dl-by-nc-de/1.0",
    "other-closed",
    "other-commercial",
    "other-freeware",
  ])("holds %s to be restricted", (code) => {
    expect(new Set(byCodeAndPage(code))).toEqual(new Set(["restricted"]));
  });

  it.each([
    "cc-by",
    "cc-by-sa",
    "apache",
    "bsd",
    "ccpdm/1.0",
    "gfdl",
    "gpl/3.0",
    "mozilla",
    "geoNutz/20131001",
    "officialWork",
    "other-open",
    "other-opensource",
    "a-code-to-come/1.0",
  ])("cannot tell what %s allows", (code) => {
    expect(new Set(byCodeAndPage(code))).toEqual(new Set(["unknown"]));
  });

  it("names registered licences only", () => {
    const ids = new Set<string>(LICENSES.map(({ id }) => id));
    for (const [code, id] of DCAT_AP_DE_LICENSES)
      if (id !== "restricted") expect(ids, code).toContain(id);
  });

  it("takes an unversioned code only with the page that settles it", () => {
    expect(standing("cc-by", `${PAGE}cc-by/4.0`)).toBe("CC-BY-4.0");
    expect(standing("cc-by", "http://creativecommons.org/licenses/by/3.0/de/")).toBe(
      "CC-BY-3.0-DE",
    );
    expect(standing("cc-by", "https://creativecommons.org/licenses/by/2.0/")).toBe("unknown");
  });

  it("weighs the text and the page together", () => {
    expect(standing("CC BY 4.0", "https://example.org/about")).toBe("CC-BY-4.0");
    expect(standing("CC BY 4.0", "https://data.example.nd/nc")).toBe("CC-BY-4.0");
    expect(standing("CC BY 4.0", "https://creativecommons.org/licenses/by-nc/4.0/")).toBe(
      "restricted",
    );
    expect(standing("CC BY 4.0, not for commercial use", `${PAGE}cc-by/4.0`)).toBe("restricted");
    expect(standing("CC BY 4.0", `${PAGE}cc-by-sa/4.0`)).toBe("unknown");
    expect(standing("Nutzungsbedingungen", "https://example.org/terms")).toBe("unknown");
  });

  it("takes a page without a text for a licence only where it is one's own", () => {
    expect(standing(undefined)).toBe("none");
    expect(standing(" ", "https://example.org/")).toBe("none");
    expect(standing(undefined, `${PAGE}cc-by/4.0`)).toBe("CC-BY-4.0");
    expect(standing("", `${PAGE}other-closed`)).toBe("restricted");
  });
});
