import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

export function pythonTest(
  name: string,
  script: string,
  { timeout = 240_000, allowBytecode = false } = {},
) {
  it(
    name,
    () => {
      const path = fileURLToPath(new URL(script, import.meta.url));
      const result = spawnSync("python3", allowBytecode ? [path] : ["-B", path], {
        encoding: "utf8",
        timeout,
        maxBuffer: 16 * 1024 * 1024,
      });
      expect(result.status, result.stdout + result.stderr).toBe(0);
    },
    timeout + 5_000,
  );
}
