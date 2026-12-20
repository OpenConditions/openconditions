import { describe, expect, it } from "vitest";
import {
  checkCatalogPair,
  checkIntegrationStrings,
  extractPlaceholders,
} from "../check-integration-strings.ts";

describe("check-integration-strings", () => {
  it("extracts ICU placeholders cleanly", () => {
    expect(extractPlaceholders("Hello {name}, {count, number} items")).toEqual(["count", "name"]);
    expect(extractPlaceholders("Plain label")).toEqual([]);
  });

  it("detects missing, extra, empty, and placeholder-mismatched keys", () => {
    const en = {
      title: "Report hazard",
      count: "{n, number} reports",
      nested: { ok: "OK" },
    };
    const de = {
      title: " ",
      count: "{total, number} Meldungen",
      extra: "Unbekannt",
    };

    const issues = checkCatalogPair("integrations/demo", "de", en, de);
    expect(issues).toEqual([
      'integrations/demo [de] "title" is empty.',
      'integrations/demo [de] "count" placeholder mismatch: expected [n], got [total].',
      'integrations/demo [de] missing key "nested.ok".',
      'integrations/demo [de] has extra key "extra" not present in en.json.',
    ]);
  });

  it("passes on the current repository", () => {
    const result = checkIntegrationStrings();
    expect(result.catalogs).toBe(2);
    expect(result.issues).toEqual([]);
  });
});
