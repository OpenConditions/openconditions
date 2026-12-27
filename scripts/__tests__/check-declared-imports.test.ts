import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  checkDeclaredImports,
  checkPackageDeclaredImports,
  packageNameOf,
} from "../check-declared-imports.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("check-declared-imports", () => {
  it("parses package names from bare and scoped specifiers", () => {
    expect(packageNameOf("./local.js")).toBeNull();
    expect(packageNameOf("node:fs")).toBeNull();
    expect(packageNameOf("fs")).toBeNull();
    expect(packageNameOf("node:test")).toBeNull();
    expect(packageNameOf("node:sqlite")).toBeNull();
    expect(packageNameOf("test")).toBe("test");
    expect(packageNameOf("sqlite")).toBe("sqlite");
    expect(packageNameOf("zod/v4")).toBe("zod");
    expect(packageNameOf("@openconditions/core/server")).toBe("@openconditions/core");
  });

  it("rejects bare node:-only module names like test/sqlite and tracks createRequire calls", () => {
    const root = mkdtempSync(join(tmpdir(), "oc-declared-creq-"));
    dirs.push(root);
    const pkgDir = join(root, "packages", "demo");
    mkdirSync(join(pkgDir, "src"), { recursive: true });
    writeFileSync(
      join(pkgDir, "package.json"),
      JSON.stringify({
        name: "@openconditions/demo",
        dependencies: {},
      }),
    );
    writeFileSync(
      join(pkgDir, "src", "index.ts"),
      [
        'import { createRequire } from "node:module";',
        'import { createRequire as cr } from "node:module";',
        'import * as mod from "node:module";',
        'import bareTest from "test";',
        'import bareSqlite from "sqlite";',
        "const req = createRequire(import.meta.url);",
        'const a = req("phantom");',
        "const aliasedReq = cr(import.meta.url);",
        'const b = aliasedReq("phantom-aliased");',
        "const nsReq = mod.createRequire(import.meta.url);",
        'const c = nsReq("phantom-ns");',
        'const d = mod.createRequire(import.meta.url)("phantom-inline");',
        "export { bareTest, bareSqlite, a, b, c, d };",
      ].join("\n"),
    );

    const violations = checkPackageDeclaredImports(pkgDir, root);
    expect(violations).toEqual([
      {
        packageName: "@openconditions/demo",
        file: "packages/demo/src/index.ts",
        line: 4,
        specifier: "test",
        packageSpec: "test",
        scope: "runtime",
      },
      {
        packageName: "@openconditions/demo",
        file: "packages/demo/src/index.ts",
        line: 5,
        specifier: "sqlite",
        packageSpec: "sqlite",
        scope: "runtime",
      },
      {
        packageName: "@openconditions/demo",
        file: "packages/demo/src/index.ts",
        line: 7,
        specifier: "phantom",
        packageSpec: "phantom",
        scope: "runtime",
      },
      {
        packageName: "@openconditions/demo",
        file: "packages/demo/src/index.ts",
        line: 9,
        specifier: "phantom-aliased",
        packageSpec: "phantom-aliased",
        scope: "runtime",
      },
      {
        packageName: "@openconditions/demo",
        file: "packages/demo/src/index.ts",
        line: 11,
        specifier: "phantom-ns",
        packageSpec: "phantom-ns",
        scope: "runtime",
      },
      {
        packageName: "@openconditions/demo",
        file: "packages/demo/src/index.ts",
        line: 12,
        specifier: "phantom-inline",
        packageSpec: "phantom-inline",
        scope: "runtime",
      },
    ]);
  });

  it("flags undeclared runtime imports while allowing declared deps, self-imports, and @types for type-only imports", () => {
    const root = mkdtempSync(join(tmpdir(), "oc-declared-"));
    dirs.push(root);
    const pkgDir = join(root, "packages", "demo");
    mkdirSync(join(pkgDir, "src"), { recursive: true });
    writeFileSync(
      join(pkgDir, "package.json"),
      JSON.stringify({
        name: "@openconditions/demo",
        dependencies: { zod: "^4.0.0" },
        devDependencies: { "@types/geojson": "^7946.0.0" },
      }),
    );
    writeFileSync(
      join(pkgDir, "src", "index.ts"),
      [
        'import { z } from "zod";',
        'import type { Point } from "geojson";',
        'import { readFileSync } from "node:fs";',
        'import { phantom } from "phantom-pkg";',
        'import { local } from "@openconditions/demo/local";',
        "export { z, readFileSync, phantom, local };",
        "export type { Point };",
      ].join("\n"),
    );

    const violations = checkPackageDeclaredImports(pkgDir, root);
    expect(violations).toEqual([
      {
        packageName: "@openconditions/demo",
        file: "packages/demo/src/index.ts",
        line: 4,
        specifier: "phantom-pkg",
        packageSpec: "phantom-pkg",
        scope: "runtime",
      },
    ]);
  });

  it("scopes createRequire bindings lexically and resolves local const specifiers", () => {
    const dir = mkdtempSync(join(tmpdir(), "oc-declared-imports-scope-"));
    try {
      mkdirSync(join(dir, "packages/demo/src"), { recursive: true });
      writeFileSync(
        join(dir, "package.json"),
        JSON.stringify({ name: "root", devDependencies: {} }),
      );
      writeFileSync(
        join(dir, "packages/demo/package.json"),
        JSON.stringify({ name: "@openconditions/demo", dependencies: {} }),
      );
      writeFileSync(
        join(dir, "packages/demo/src/index.ts"),
        [
          'import { createRequire as make } from "node:module";',
          "export function a() {",
          "  const load = make(import.meta.url);",
          '  return load("node:fs");',
          "}",
          "export function b(load: (key: string) => string) {",
          '  return load("config");',
          "}",
          "export function c() {",
          "  const req = make(import.meta.url);",
          '  const id = "phantom-const";',
          "  return req(id);",
          "}",
        ].join("\n"),
      );
      const result = checkDeclaredImports(dir);
      expect(result.violations).toEqual([
        {
          packageName: "@openconditions/demo",
          file: "packages/demo/src/index.ts",
          line: 12,
          specifier: "phantom-const",
          packageSpec: "phantom-const",
          scope: "runtime",
        },
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("passes across the current repository", () => {
    const result = checkDeclaredImports();
    expect(result.packages).toBeGreaterThan(20);
    expect(result.violations).toEqual([]);
  }, 60_000);
});
