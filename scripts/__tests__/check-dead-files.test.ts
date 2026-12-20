import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  checkDeadFiles,
  collectModuleSpecifiers,
  resolveRelativeSource,
} from "../check-dead-files.ts";

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function createTempRepo(): string {
  const root = mkdtempSync(join(tmpdir(), "oc-dead-files-"));
  dirs.push(root);
  writeFileSync(
    join(root, "package.json"),
    JSON.stringify({ name: "fixture-repo", private: true }),
  );
  return root;
}

function writeFixtureFile(root: string, relPath: string, content: string): string {
  const abs = join(root, relPath);
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, content);
  return abs;
}

describe("check-dead-files", () => {
  it("extracts static, re-export, type-only, dynamic import, require, createRequire, and URL specifiers", () => {
    const source = [
      'import { a } from "./static.js";',
      'import type { T } from "./types.js";',
      'export { b } from "./reexport.js";',
      'export * from "./star.js";',
      'type Inline = import("./inline-type.js").Thing;',
      'const lazy = () => import("./dynamic.js");',
      "const req = createRequire(import.meta.url);",
      'const c = req("./via-create-require.js");',
      'const d = require("./via-require.js");',
      'const child = new URL("./worker-child.js", import.meta.url);',
      "export { a, lazy, c, d, child };",
      "export type { T, Inline };",
    ].join("\n");

    expect(collectModuleSpecifiers(source, "src/index.ts")).toEqual([
      "./static.js",
      "./types.js",
      "./reexport.js",
      "./star.js",
      "./inline-type.js",
      "./dynamic.js",
      "./via-create-require.js",
      "./via-require.js",
      "./worker-child.js",
    ]);
  });

  it("resolves NodeNext .js/.mjs specifiers to .ts/.tsx and directory index files", () => {
    const existing = new Set([
      "/repo/packages/a/src/helper.ts",
      "/repo/packages/a/src/view.tsx",
      "/repo/packages/a/src/nested/index.ts",
    ]);
    const from = "/repo/packages/a/src/index.ts";
    expect(resolveRelativeSource(from, "./helper.js", existing)).toBe(
      "/repo/packages/a/src/helper.ts",
    );
    expect(resolveRelativeSource(from, "./view.mjs", existing)).toBe(
      "/repo/packages/a/src/view.tsx",
    );
    expect(resolveRelativeSource(from, "./nested", existing)).toBe(
      "/repo/packages/a/src/nested/index.ts",
    );
    expect(resolveRelativeSource(from, "./nested/index.js", existing)).toBe(
      "/repo/packages/a/src/nested/index.ts",
    );
    expect(resolveRelativeSource(from, "zod", existing)).toBeNull();
  });

  it("traces reachable modules across direct imports, transitive re-exports, and dynamic import()", () => {
    const root = createTempRepo();
    writeFixtureFile(
      root,
      "packages/demo/package.json",
      JSON.stringify({
        name: "@demo/pkg",
        exports: { ".": { types: "./dist/index.d.ts", import: "./dist/index.js" } },
      }),
    );
    writeFixtureFile(
      root,
      "packages/demo/src/index.ts",
      'export { greet } from "./barrel.js";\nexport const load = () => import("./lazy.js");\n',
    );
    writeFixtureFile(root, "packages/demo/src/barrel.ts", 'export * from "./leaf.js";\n');
    writeFixtureFile(root, "packages/demo/src/leaf.ts", "export const greet = () => 'hi';\n");
    writeFixtureFile(root, "packages/demo/src/lazy.ts", "export const lazyValue = 42;\n");

    const report = checkDeadFiles(root);
    expect(report.workspaces).toBe(1);
    expect(report.scannedFiles).toBe(4);
    expect(report.orphans).toEqual([]);
  });

  it("detects unreferenced orphan files and test-only files never imported by production code", () => {
    const root = createTempRepo();
    writeFixtureFile(
      root,
      "packages/demo/package.json",
      JSON.stringify({
        name: "@demo/pkg",
        exports: { ".": "./dist/index.js" },
      }),
    );
    writeFixtureFile(root, "packages/demo/src/index.ts", "export const ok = true;\n");
    writeFixtureFile(root, "packages/demo/src/unused.ts", "export const dead = 1;\n");
    writeFixtureFile(
      root,
      "packages/demo/src/test-only-helper.ts",
      "export const onlyUsedByTests = () => 123;\n",
    );
    writeFixtureFile(
      root,
      "packages/demo/src/__tests__/helper.test.ts",
      'import { onlyUsedByTests } from "../test-only-helper.js";\nexport { onlyUsedByTests };\n',
    );
    writeFixtureFile(
      root,
      "packages/demo/src/inline.test.ts",
      'import { dead } from "./unused.js";\nexport { dead };\n',
    );
    writeFixtureFile(root, "packages/demo/src/skip.spec.ts", "export const spec = true;\n");
    writeFixtureFile(root, "packages/demo/src/ambient.d.ts", "export type Ambient = string;\n");
    writeFixtureFile(
      root,
      "packages/demo/src/schema.generated.ts",
      "export const generated = true;\n",
    );

    const report = checkDeadFiles(root);
    expect(report.scannedFiles).toBe(3);
    expect(report.orphans).toEqual([
      {
        workspace: "packages/demo",
        packageName: "@demo/pkg",
        file: "packages/demo/src/test-only-helper.ts",
      },
      {
        workspace: "packages/demo",
        packageName: "@demo/pkg",
        file: "packages/demo/src/unused.ts",
      },
    ]);
  });

  it("discovers roots from wildcard exports, bin, scripts, Dockerfiles, tsup.config, manifest.json, and repo scripts", () => {
    const root = createTempRepo();
    writeFixtureFile(
      root,
      "package.json",
      JSON.stringify({
        name: "fixture-repo",
        private: true,
        scripts: {
          "run-op": "pnpm --filter @demo/svc exec tsx src/ops/root-script.ts",
        },
      }),
    );

    // Package with wildcard exports + bin.
    writeFixtureFile(
      root,
      "packages/specs/package.json",
      JSON.stringify({
        name: "@demo/specs",
        bin: { demo: "./dist/cli-entry.js" },
        exports: {
          ".": "./dist/index.js",
          "./standards/*": "./dist/standards/*.js",
        },
      }),
    );
    writeFixtureFile(root, "packages/specs/src/index.ts", "export const v = 1;\n");
    writeFixtureFile(root, "packages/specs/src/cli-entry.ts", "export const cli = true;\n");
    writeFixtureFile(root, "packages/specs/src/standards/alpha.ts", "export const alpha = true;\n");
    writeFixtureFile(root, "packages/specs/src/standards/beta.ts", "export const beta = true;\n");

    // Service with Dockerfile CMD, package script, tsup entry, standard openapi.ts, and script import.
    writeFixtureFile(
      root,
      "services/svc/package.json",
      JSON.stringify({
        name: "@demo/svc",
        scripts: {
          admin: "tsx src/ops/admin.ts",
        },
      }),
    );
    writeFixtureFile(
      root,
      "services/svc/Dockerfile",
      'FROM node:24\nCMD ["node", "dist/docker-entry.js"]\n',
    );
    writeFixtureFile(
      root,
      "services/svc/tsup.config.ts",
      'export default { entry: { child: "src/child.ts" } };\n',
    );
    writeFixtureFile(root, "services/svc/src/docker-entry.ts", "export const up = true;\n");
    writeFixtureFile(root, "services/svc/src/openapi.ts", "export const spec = {};\n");
    writeFixtureFile(root, "services/svc/src/ops/admin.ts", "export const admin = true;\n");
    writeFixtureFile(root, "services/svc/src/ops/root-script.ts", "export const rootOp = true;\n");
    writeFixtureFile(root, "services/svc/src/ops/from-repo-script.ts", "export const ok = true;\n");
    writeFixtureFile(root, "services/svc/src/child.ts", "export const child = true;\n");
    writeFixtureFile(
      root,
      "scripts/invoke-svc.ts",
      'import { ok } from "../services/svc/src/ops/from-repo-script.js";\nexport { ok };\n',
    );

    // Integration with manifest.json backend/frontend entries including TSX.
    writeFixtureFile(root, "integrations/ext/package.json", JSON.stringify({ name: "@demo/ext" }));
    writeFixtureFile(
      root,
      "integrations/ext/manifest.json",
      JSON.stringify({
        backend: { entry: "dist/backend/index.mjs" },
        frontend: { entry: "dist/web/index.mjs" },
      }),
    );
    writeFixtureFile(root, "integrations/ext/src/backend/index.ts", "export const be = true;\n");
    writeFixtureFile(
      root,
      "integrations/ext/src/web/index.tsx",
      'import { Button } from "./Button.js";\nexport { Button };\n',
    );
    writeFixtureFile(
      root,
      "integrations/ext/src/web/Button.tsx",
      "export const Button = () => null;\n",
    );

    const report = checkDeadFiles(root);
    expect(report.workspaces).toBe(3);
    expect(report.orphans).toEqual([]);
  });

  it("does not let an unreachable dead file in one workspace rescue a dead file in another", () => {
    const root = createTempRepo();
    writeFixtureFile(
      root,
      "packages/a/package.json",
      JSON.stringify({ name: "@demo/a", exports: { ".": "./dist/index.js" } }),
    );
    writeFixtureFile(root, "packages/a/src/index.ts", "export const a = 1;\n");
    writeFixtureFile(
      root,
      "packages/a/src/dead-a.ts",
      'import { deadB } from "../../b/src/dead-b.js";\nexport { deadB };\n',
    );
    writeFixtureFile(
      root,
      "packages/b/package.json",
      JSON.stringify({ name: "@demo/b", exports: { ".": "./dist/index.js" } }),
    );
    writeFixtureFile(root, "packages/b/src/index.ts", "export const b = 2;\n");
    writeFixtureFile(root, "packages/b/src/dead-b.ts", "export const deadB = 3;\n");

    const report = checkDeadFiles(root);
    expect(report.orphans.map((o) => o.file)).toEqual([
      "packages/a/src/dead-a.ts",
      "packages/b/src/dead-b.ts",
    ]);
  });

  it("resolves local const string bindings in dynamic import() and require()", () => {
    const root = createTempRepo();
    writeFixtureFile(
      root,
      "packages/demo/package.json",
      JSON.stringify({
        name: "@demo/pkg",
        exports: { ".": "./dist/index.js" },
      }),
    );
    writeFixtureFile(
      root,
      "packages/demo/src/index.ts",
      [
        'const part = "./active.js";',
        'const reqPart = "./required.js";',
        "export const load = () => import(part);",
        "export const loadReq = () => require(reqPart);",
      ].join("\n"),
    );
    writeFixtureFile(root, "packages/demo/src/active.ts", "export const active = true;\n");
    writeFixtureFile(root, "packages/demo/src/required.ts", "export const required = true;\n");

    const report = checkDeadFiles(root);
    expect(report.orphans).toEqual([]);
  });

  it("flags an unreachable src/worker.ts imported only by a test when a service declares explicit entrypoints", () => {
    const root = createTempRepo();
    writeFixtureFile(
      root,
      "services/svc/package.json",
      JSON.stringify({
        name: "@demo/svc",
        main: "dist/main.js",
      }),
    );
    writeFixtureFile(root, "services/svc/src/main.ts", "export const started = true;\n");
    writeFixtureFile(root, "services/svc/src/worker.ts", "export const unusedWorker = true;\n");
    writeFixtureFile(
      root,
      "services/svc/src/__tests__/worker.test.ts",
      'import { unusedWorker } from "../worker.js";\nexport { unusedWorker };\n',
    );

    const report = checkDeadFiles(root);
    expect(report.orphans).toEqual([
      {
        workspace: "services/svc",
        packageName: "@demo/svc",
        file: "services/svc/src/worker.ts",
      },
    ]);
  });

  it("follows renamed createRequire imports with const string bindings", () => {
    const root = createTempRepo();
    writeFixtureFile(
      root,
      "packages/demo/package.json",
      JSON.stringify({
        name: "@demo/pkg",
        exports: { ".": "./dist/index.js" },
      }),
    );
    writeFixtureFile(
      root,
      "packages/demo/src/index.ts",
      [
        'import { createRequire as make } from "node:module";',
        "const req = make(import.meta.url);",
        'const name = "./loaded.js";',
        "export const loaded = req(name);",
      ].join("\n"),
    );
    writeFixtureFile(root, "packages/demo/src/loaded.ts", "export const ok = true;\n");

    const report = checkDeadFiles(root);
    expect(report.orphans).toEqual([]);
  });

  it("scans all workspaces across the current repository", () => {
    const report = checkDeadFiles();
    expect(report.workspaces).toBeGreaterThanOrEqual(35);
    expect(report.scannedFiles).toBeGreaterThan(500);
    expect(report.entryRoots).toBeGreaterThan(40);
  }, 60_000);
});
