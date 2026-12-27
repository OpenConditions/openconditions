import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { findCodeHygieneFindings } from "../check-code-hygiene.ts";
import { collectModuleSpecifiers } from "../check-dead-files.ts";
import { checkPackageDeclaredImports } from "../check-declared-imports.ts";
import { findEgressHttpFindings } from "../check-egress-http.ts";

const path = "packages/sample/src/example.ts";

function declared(source: string) {
  const root = mkdtempSync(join(tmpdir(), "loader-bindings-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const pkg = join(root, "packages/sample");
  mkdirSync(join(pkg, "src"), { recursive: true });
  writeFileSync(join(pkg, "package.json"), '{"name":"sample"}');
  writeFileSync(join(root, path), source);
  return checkPackageDeclaredImports(pkg, root).map(({ line, specifier }) => [line, specifier]);
}

const lateImports = [
  "const req = make(import.meta.url);",
  'req("late-alias");',
  "const other = mod.createRequire(import.meta.url);",
  'other("late-namespace");',
  'function shadow(make: Function) { const local = make(); local("ignored"); }',
  'const typed = typeOnly(import.meta.url); typed("also-ignored");',
  'import {createRequire as make, type createRequire as typeOnly} from "node:module";',
  'import * as mod from "module";',
].join("\n");

it("finds dependencies loaded through late runtime imports in the reachability graph", () => {
  expect(collectModuleSpecifiers(lateImports, path)).toEqual([
    "late-alias",
    "late-namespace",
    "node:module",
    "module",
  ]);
});
it("reports late imported loaders at their actual calls in the declared-import gate", () => {
  expect(declared(lateImports)).toEqual([
    [2, "late-alias"],
    [4, "late-namespace"],
  ]);
});

it("keeps the graph's broader loader heuristics separate from runtime dependency checks", () => {
  const source = [
    'const implicit = createRequire(import.meta.url); implicit("implicit");',
    'import * as mod from "module";',
    'const awaited = (await mod).createRequire(import.meta.url); awaited("awaited");',
    'const nested = mod.createRequire(import.meta.url)("node:module");',
    'nested.createRequire(import.meta.url)("nested");',
    'import eq = require("module");',
    'eq.createRequire(import.meta.url)("explicit");',
  ].join("\n");
  expect(collectModuleSpecifiers(source, path)).toEqual([
    "implicit",
    "module",
    "awaited",
    "node:module",
    "nested",
    "module",
    "explicit",
  ]);
  expect(declared(source)).toEqual([[7, "explicit"]]);
});

it("counts each const HTTP load and use once, with lexical and mutable shadows", () => {
  const source = [
    'export const client = "undici" as const;',
    "const lib = await (import(client!));",
    "lib.request(url);",
    "const alias = client; require(alias);",
    "function injected(client: string) { return import(client); }",
    '{ const client = "local"; void import(client); }',
    'let mutable = "got"; void import(mutable);',
    "try {} catch (client) { void import(client); }",
    "function local(require: Function) { require(client); }",
    "void import(client);",
  ].join("\n");
  expect(findEgressHttpFindings(source, path).map(({ rule, line }) => [rule, line])).toEqual([
    ["raw-fetch", 2],
    ["raw-fetch", 3],
    ["raw-fetch", 4],
    ["raw-fetch", 10],
  ]);
});

it.each(["\n", "\r\n", "\r", "\u2028", "\u2029"])(
  "counts JS lines separated by %j and preserves inline comments",
  (separator) => {
    const source = [
      "const text = '🌐'; // ----",
      "\t // ----",
      "   // eslint-disable-next-line rule",
      "x();",
    ].join(separator);
    expect(findCodeHygieneFindings(path, source).map(({ line, rule }) => [line, rule])).toEqual([
      [2, "divider-comment"],
      [3, "eslint-disable"],
    ]);
  },
);
