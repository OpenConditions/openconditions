import { spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { TEST_SECRETS_KEY } from "@openconditions/test-database";
import { describe, expect, it } from "vitest";

const serviceDir = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

const SUBPATHS = [
  "dist/contrib.js",
  "dist/federation/inbox.js",
  "dist/federation/tombstone.js",
] as const;

describe("contributions-api ESM bundle smoke", () => {
  it.each(SUBPATHS)("imports %s cleanly in a fresh Node ESM process", (relPath) => {
    const entryUrl = pathToFileURL(resolve(serviceDir, relPath)).href;
    const result = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `const mod = await import(${JSON.stringify(entryUrl)}); if (!mod || Object.keys(mod).length === 0) throw new Error("empty module");`,
      ],
      { cwd: serviceDir, encoding: "utf8" },
    );
    expect(result.status, result.stderr || result.stdout).toBe(0);
  });

  it("loads dist/main.js without module/dynamic-require crashes", () => {
    const mainPath = resolve(serviceDir, "dist/main.js");
    // Run with an empty environment so main.js executes its full ESM import graph
    // and exits on missing required configuration (never on an import/bundling crash).
    const result = spawnSync(process.execPath, [mainPath], {
      cwd: serviceDir,
      encoding: "utf8",
      env: { PATH: process.env.PATH ?? "" },
    });
    expect(result.status, result.stderr || result.stdout).toBe(1);
    expect(result.stderr).toContain("DATABASE_URL is required");
    expect(result.stderr).not.toContain("Dynamic require");
    expect(result.stderr).not.toContain("ERR_MODULE_NOT_FOUND");
    expect(result.stderr).not.toContain("SyntaxError");
  });

  it("refuses a universal proxy list before it reads the database", () => {
    const result = spawnSync(process.execPath, [resolve(serviceDir, "dist/main.js")], {
      cwd: serviceDir,
      encoding: "utf8",
      timeout: 10_000,
      env: {
        DATABASE_URL: "postgres://nobody@127.0.0.1:1/none",
        OPENCONDITIONS_INSTANCE_ID: "proxy.example.org",
        OPENCONDITIONS_SECRETS_KEY: TEST_SECRETS_KEY,
        OPENCONDITIONS_CONTRIBUTIONS_TRUSTED_PROXIES: "::/1,8000::/1",
      },
    });
    expect(result.status, result.stderr).toBe(1);
    expect(result.stderr).toMatch(
      /OPENCONDITIONS_CONTRIBUTIONS_TRUSTED_PROXIES: .*trust every address/,
    );
    expect(result.stderr).not.toContain("ECONNREFUSED");
  });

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
