import { spawnSync } from "node:child_process";
import { expect } from "vitest";

/** Verify a small control before exercising each adversarial input through the built ESM entry. */
export function runBoundedScript(script: string, ...args: string[]) {
  const entry = new URL("../../../dist/index.js", import.meta.url).href;
  const child = spawnSync(
    process.execPath,
    ["--max-old-space-size=96", "--input-type=module", "-e", script, entry, ...args],
    { encoding: "utf8", timeout: 2000, maxBuffer: 4096 },
  );
  expect(child.stdout).toContain("control passed");
  expect(child.error).toBeUndefined();
  expect(child.status, child.stderr).toBe(0);
  expect(child.stdout.trim()).toBe("control passed\ndecoded");
}
