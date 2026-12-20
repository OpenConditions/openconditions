import { describe, expect, it } from "vitest";
import {
  checkCatalogPair,
  checkIntegrationStrings,
  extractPlaceholders,
} from "../check-integration-strings.ts";

describe("check-integration-strings", () => {
  it("extracts ICU placeholders cleanly, including nested plural/select/selectordinal branches and quotes", () => {
    expect(extractPlaceholders("Hello {name}, {count, number} items")).toEqual(["count", "name"]);
    expect(extractPlaceholders("Plain label")).toEqual([]);
    expect(extractPlaceholders("{count, plural, one {{value} km} other {{wert} km}}")).toEqual([
      "count",
      "value",
      "wert",
    ]);
    expect(
      extractPlaceholders(
        "{count, plural, offset:1 =0 {No {item}} one {# {item}} other {# {items}}}",
      ),
    ).toEqual(["count", "item", "items"]);
    expect(
      extractPlaceholders(
        "{rank, selectordinal, one {{place}st} other {{kind, select, fast {{place}th} other {{place}th}}}}",
      ),
    ).toEqual(["kind", "place", "rank"]);
    expect(extractPlaceholders("It's '{notAPlaceholder}' and ''{real}'' with '{#'")).toEqual([
      "real",
    ]);
  });

  it("detects nested ICU placeholder mismatches across plural and select branches", () => {
    const en = {
      distance: "{count, plural, one {{value} km} other {{value} km}}",
    };
    const de = {
      distance: "{count, plural, one {{value} km} other {{wert} km}}",
    };

    expect(checkCatalogPair("integrations/demo", "de", en, de)).toEqual([
      'integrations/demo [de] "distance" placeholder mismatch: expected [count, value], got [count, value, wert].',
    ]);
  });

  it("reports non-string leaf entries (numbers, booleans, null, empty arrays)", () => {
    const en = {
      title: "Demo",
      count: 42,
      enabled: true,
      empty: null,
      list: [],
    };
    const de = {
      title: 123,
      count: "42",
      enabled: false,
      empty: "leer",
      list: [99],
    };

    expect(checkCatalogPair("integrations/demo", "de", en, de)).toEqual([
      'integrations/demo [en] "count" must be a string, got number.',
      'integrations/demo [en] "enabled" must be a string, got boolean.',
      'integrations/demo [en] "empty" must be a string, got null.',
      'integrations/demo [en] "list" must not be an empty array.',
      'integrations/demo [de] "title" must be a string, got number.',
      'integrations/demo [de] "enabled" must be a string, got boolean.',
      'integrations/demo [de] "list[0]" must be a string, got number.',
    ]);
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

  it("preserves full Unicode ICU placeholder names without truncating", () => {
    expect(
      extractPlaceholders("{count, plural, one {{straße} on {道路}} other {{straße} on {道路}}}"),
    ).toEqual(["count", "straße", "道路"]);

    const issues = checkCatalogPair(
      "integrations/demo",
      "de",
      { street: "{count, plural, one {{straße} on {道路}} other {{straße} on {道路}}}" },
      { street: "{count, plural, one {{straßen}} other {{straßen}}}" },
    );
    expect(issues).toEqual([expect.stringContaining('"street" placeholder mismatch')]);
  });

  it("passes on the current repository", () => {
    const result = checkIntegrationStrings();
    expect(result.catalogs).toBe(2);
    expect(result.issues).toEqual([]);
  });
});
