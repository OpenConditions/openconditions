import { Licensing } from "@openconditions/model";
import { describe, expect, it } from "vitest";
import { LICENSES } from "./catalog/licenses.js";
import { captureLicensing, reusableLicense } from "./licensing.js";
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
  [
    "Open Government Licence https://www.nationalarchives.gov.uk/doc/open-government-licence/version/3/",
    "OGL-UK-3.0",
  ],
])("knows the licence written %j", (written, id) => {
  expect(reusableLicense(written)?.id).toBe(id);
});

it.each([
  undefined,
  "",
  "NOASSERTION",
  "constructor",
  "Open data",
  // Another version, and terms its words say more of.
  "CC BY 3.0",
  "CC BY-NC 4.0",
  "CC BY 4.0, not for commercial use",
  "Licensed under Attribution-NonCommercial-ShareAlike 3.0 : http://creativecommons.org/licenses/by-nc-sa/3.0/",
  "https://creativecommons.org/licenses/by-nc/4.0/",
  // Known, and sold by permission only.
  "LicenseRef-opendata-swiss-terms-by-ask",
])("clears nothing under %j", (written) => {
  expect(reusableLicense(written)).toBeUndefined();
});
