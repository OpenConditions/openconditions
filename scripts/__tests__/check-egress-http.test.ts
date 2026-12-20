import { describe, expect, it } from "vitest";
import {
  checkEgressHttp,
  type EgressHttpExceptions,
  findEgressHttpFindings,
} from "../check-egress-http.ts";

const NO_EXCEPTIONS: EgressHttpExceptions = {
  "raw-fetch": {},
  "null-island": {},
};

describe("check-egress-http", () => {
  it("flags raw global fetch and HTTP-library imports while ignoring shadowed/injected fetch", () => {
    const source = [
      'import { fetch as uf } from "undici";',
      'import type { Dispatcher } from "undici";',
      "export async function bad(url: string) {",
      "  await fetch(url);",
      "  await globalThis.fetch(url);",
      "}",
      "export async function ok(fetch: typeof globalThis.fetch, url: string) {",
      "  return fetch(url);",
      "}",
    ].join("\n");

    const findings = findEgressHttpFindings(source, "packages/roads/src/example.ts");
    expect(findings.map((f) => [f.rule, f.line])).toEqual([
      ["raw-fetch", 1],
      ["raw-fetch", 4],
      ["raw-fetch", 5],
    ]);
  });

  it("flags null-island coordinate zero fallbacks and ignores non-coordinate defaults", () => {
    const source = [
      "const a = { lat: place.lat ?? 0, lon: place.lon || 0 };",
      "const b = row.latitude ?? 0;",
      "const c = item.count ?? 0;",
      "const d = item.latency ?? 0;",
    ].join("\n");

    const findings = findEgressHttpFindings(source, "packages/roads/src/coords.ts");
    expect(findings.map((f) => [f.rule, f.line])).toEqual([
      ["null-island", 1],
      ["null-island", 1],
      ["null-island", 2],
    ]);
  });

  it("validates exact exception counts and rejects obsolete or unscanned exceptions", () => {
    const modules = new Map([
      ["packages/roads/src/a.ts", "export const run = (u: string) => fetch(u);"],
      ["packages/roads/src/clean.ts", "export const ok = true;"],
    ]);

    expect(checkEgressHttp(modules, NO_EXCEPTIONS)).toEqual([
      expect.stringContaining("packages/roads/src/a.ts calls raw fetch"),
    ]);

    expect(
      checkEgressHttp(modules, {
        "raw-fetch": { "packages/roads/src/a.ts": { count: 1, reason: "transport" } },
        "null-island": {},
      }),
    ).toEqual([]);

    expect(
      checkEgressHttp(modules, {
        "raw-fetch": {
          "packages/roads/src/a.ts": { count: 2, reason: "stale" },
          "packages/roads/src/clean.ts": { count: 1, reason: "gone" },
          "packages/roads/src/missing.ts": { count: 1, reason: "deleted" },
        },
        "null-island": {},
      }),
    ).toEqual([
      expect.stringContaining("holds 1 raw-fetch findings; its exception allows 2"),
      "packages/roads/src/clean.ts has no raw-fetch findings any more; remove its exception.",
      "packages/roads/src/missing.ts is listed as a raw-fetch exception but is not scanned.",
    ]);
  });
});
