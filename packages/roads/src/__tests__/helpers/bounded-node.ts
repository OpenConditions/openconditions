import { spawnSync } from "node:child_process";
import { expect } from "vitest";

export function expectBoundedDecode(script: string, input: unknown) {
  const result = spawnSync(
    process.execPath,
    [
      "--max-old-space-size=96",
      "--input-type=module",
      "-e",
      script,
      new URL("../../../dist/index.js", import.meta.url).href,
      JSON.stringify(input),
    ],
    { encoding: "utf8", timeout: 2000, maxBuffer: 4096 },
  );
  expect(result.stdout).toContain("control passed");
  expect(result.error).toBeUndefined();
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout.trim()).toBe("control passed\ndecoded");
}
