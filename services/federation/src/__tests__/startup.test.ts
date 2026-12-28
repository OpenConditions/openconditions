import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const serviceDir = resolve(import.meta.dirname, "../..");

describe("federation startup checks", () => {
  it.each(["0", "1001", "lots"])(
    "refuses to start with a write batch size of %s, before it reads the database",
    (size) => {
      const result = spawnSync(process.execPath, [resolve(serviceDir, "dist/main.js")], {
        cwd: serviceDir,
        encoding: "utf8",
        env: {
          PATH: process.env.PATH ?? "",
          DATABASE_URL: "postgres://nobody@127.0.0.1:1/none",
          OPENCONDITIONS_DB_WRITE_BATCH_SIZE: size,
        },
      });
      expect(result.status, result.stderr || result.stdout).toBe(1);
      expect(result.stderr).toContain(`OPENCONDITIONS_DB_WRITE_BATCH_SIZE: "${size}"`);
      expect(result.stderr).not.toContain("ECONNREFUSED");
    },
  );
});
