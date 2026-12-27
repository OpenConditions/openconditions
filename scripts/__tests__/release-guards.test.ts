import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { setupRelease } from "./product-release-fixtures.js";

const proof = "scripts/fixtures/prove-product-preparation.py";
it("fails preview promotion on intervening registry drift", () => {
  const result = spawnSync("python3", ["-B", "scripts/__tests__/test_product_preview.py"], {
    encoding: "utf8",
  });
  expect(result.status, result.stderr).toBe(0);
});

it("refuses optimized offline proofs before any receipt or tool access", () => {
  const result = spawnSync("python3", ["-B", "-O", proof, "--help"], { encoding: "utf8" });
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("requires Python assertions");
});

it("rejects the portable fixture's missing optional flag at the native frozen-field check", () => {
  const fixture = setupRelease();
  const path = join(fixture.repo, "extension.json");
  const original = readFileSync(path, "utf8");
  const mutated = spawnSync(
    "python3",
    [
      "-B",
      "-c",
      `import runpy, sys
change = runpy.run_path(sys.argv[1])["default_federation"]
sys.stdout.buffer.write(change(sys.stdin.buffer.read()))`,
      proof,
    ],
    { input: original, encoding: "utf8" },
  );
  expect(mutated.status, mutated.stderr).toBe(0);
  const expected = JSON.parse(original);
  const federation = expected.services.find(
    (s: { service: string }) => s.service === "openconditions-federation",
  );
  expect(federation.optional).toBe(true);
  delete federation.optional;
  expect(JSON.parse(mutated.stdout)).toEqual(expected);
  writeFileSync(path, mutated.stdout);
  const result = fixture.check();
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("frozen extension field changed");
});
