import { spawnSync } from "node:child_process";
import { expect } from "vitest";

/** Runs a script against a built entry in a small heap. `timeout` is part of the bound: raise it where the script checks memory, not time. */
export function expectBoundedParse(
  script: string,
  data: string,
  timeout = 2000,
  entry: "index" | "readers" = "index",
) {
  const result = spawnSync(
    process.execPath,
    [
      "--max-old-space-size=96",
      "--input-type=module",
      "-e",
      script,
      new URL(`../../../dist/${entry}.js`, import.meta.url).href,
      data,
    ],
    { encoding: "utf8", timeout, maxBuffer: 4096 },
  );
  expect(result.stdout).toContain("control passed");
  expect(result.error).toBeUndefined();
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout.trim()).toBe("control passed\ndecoded");
}
