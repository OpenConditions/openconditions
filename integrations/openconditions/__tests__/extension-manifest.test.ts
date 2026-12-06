import { readFileSync } from "node:fs";
import { validateExtensionManifest } from "@openmapx/extension-contracts/extension";
import { describe, expect, test } from "vitest";

// The repository's extension manifest, validated by the same contract package
// OpenMapX admits it with, so a pull request finds what a release would refuse.
const extension = JSON.parse(
  readFileSync(new URL("../../../extension.json", import.meta.url), "utf8"),
) as { config?: { key: string }[] };

describe("extension.json", () => {
  test("satisfies OpenMapX's extension manifest contract", () => {
    expect(validateExtensionManifest(extension)).toEqual({ valid: true, errors: [] });
  });

  test("would be refused with a config key outside the contract's pattern", () => {
    expect(extension.config?.length).toBeGreaterThan(0);
    const broken = structuredClone(extension);
    broken.config![0]!.key = "Not-A-Key";
    expect(validateExtensionManifest(broken).valid).toBe(false);
  });
});
