import { describe, expect, it } from "vitest";
import {
  checkEgressHttp,
  EGRESS_HTTP_EXCEPTIONS,
  type EgressHttpExceptions,
  findEgressHttpFindings,
} from "../check-egress-http.ts";

const NO_EXCEPTIONS: EgressHttpExceptions = {
  "raw-fetch": {},
  "null-island": {},
};

describe("check-egress-http", () => {
  it("flags raw global fetch and HTTP-library imports while ignoring shadowed/injected fetch", () => {
    const source = [
      'import { fetch as uf } from "undici";',
      'import type { Dispatcher } from "undici";',
      "export async function bad(url: string) {",
      "  await fetch(url);",
      "  await globalThis.fetch(url);",
      "}",
      "export async function ok(fetch: typeof globalThis.fetch, url: string) {",
      "  return fetch(url);",
      "}",
    ].join("\n");

    const findings = findEgressHttpFindings(source, "packages/roads/src/example.ts");
    expect(findings.map((f) => [f.rule, f.line])).toEqual([
      ["raw-fetch", 1],
      ["raw-fetch", 4],
      ["raw-fetch", 5],
    ]);
  });

  it("catches parenthesized, type-asserted, non-null, destructured, and aliased global fetch calls", () => {
    const source = [
      "export async function bypasses(url: string) {",
      "  await (globalThis).fetch(url);",
      "  await (globalThis as typeof globalThis).fetch(url);",
      "  await globalThis!.fetch(url);",
      "  const { fetch: send } = globalThis;",
      "  await send(url);",
      "  const alias = globalThis.fetch;",
      "  await alias(url);",
      "  const winAlias = window.fetch;",
      "  await winAlias(url);",
      "  const { fetch: selfSend } = self;",
      "  await selfSend(url);",
      "}",
    ].join("\n");

    const findings = findEgressHttpFindings(source, "packages/roads/src/bypasses.ts");
    const lines = new Set(findings.map((f) => f.line));
    expect(findings.every((f) => f.rule === "raw-fetch")).toBe(true);
    expect([...lines].sort((a, b) => a - b)).toEqual([2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
  });

  it("allows legitimate injected clients and shadowed fetch parameters", () => {
    const source = [
      "export async function withClient(client: { fetch: typeof fetch }, url: string) {",
      "  const { fetch: send } = client;",
      "  await client.fetch(url);",
      "  return send(url);",
      "}",
      "export async function withParam(fetch: typeof globalThis.fetch, url: string) {",
      "  const send = fetch;",
      "  await fetch(url);",
      "  return send(url);",
      "}",
    ].join("\n");

    expect(findEgressHttpFindings(source, "packages/roads/src/injected.ts")).toEqual([]);
  });

  it("counts call sites of imported HTTP-library bindings and fails excepted files when extra calls are added", () => {
    const source = [
      'import { fetch as undiciFetch } from "undici";',
      'import * as undici from "undici";',
      'import axios from "axios";',
      "export async function calls(url: string) {",
      "  await undiciFetch(url);",
      "  await undici.request(url);",
      "  await axios.get(url);",
      "}",
    ].join("\n");

    const findings = findEgressHttpFindings(source, "packages/roads/src/http-calls.ts");
    expect(findings.map((f) => [f.rule, f.line])).toEqual([
      ["raw-fetch", 1],
      ["raw-fetch", 2],
      ["raw-fetch", 3],
      ["raw-fetch", 5],
      ["raw-fetch", 6],
      ["raw-fetch", 7],
    ]);

    const downloadExcepted =
      EGRESS_HTTP_EXCEPTIONS["raw-fetch"]["packages/ingest-framework/src/download.ts"];
    expect(downloadExcepted).toBeDefined();
    const withExtraCall = new Map([
      [
        "packages/ingest-framework/src/download.ts",
        [
          'import { fetch as undiciFetch } from "undici";',
          "export const wire = () => undiciFetch;",
          "export const leaked = (url: string) => undiciFetch(url);",
        ].join("\n"),
      ],
    ]);
    const failures = checkEgressHttp(withExtraCall, {
      "raw-fetch": {
        "packages/ingest-framework/src/download.ts": downloadExcepted!,
      },
      "null-island": {},
    });
    expect(failures).toEqual([
      expect.stringContaining(
        `packages/ingest-framework/src/download.ts holds 2 raw-fetch findings; its exception allows ${downloadExcepted!.count}.`,
      ),
    ]);
  });

  it("flags null-island coordinate zero fallbacks across parens, chains, and numeric conversions", () => {
    const source = [
      "const a = { lat: place.lat ?? 0, lon: place.lon || 0 };",
      "const b = row.latitude ?? 0;",
      "const c = item.count ?? 0;",
      "const d = item.latency ?? 0;",
      "const e = row.lon ?? (0);",
      "const f = row.lat ?? fallback ?? 0;",
      "const g = row.lat ?? (fallback ?? 0);",
      "const h = Number(row.lat) || 0;",
      "const i = parseFloat(row.lon) || 0;",
      "const j = Number.parseFloat(row.latitude) ?? 0;",
    ].join("\n");

    const findings = findEgressHttpFindings(source, "packages/roads/src/coords.ts");
    expect(findings.map((f) => [f.rule, f.line])).toEqual([
      ["null-island", 1],
      ["null-island", 1],
      ["null-island", 2],
      ["null-island", 5],
      ["null-island", 6],
      ["null-island", 7],
      ["null-island", 8],
      ["null-island", 9],
      ["null-island", 10],
    ]);
  });

  it("validates exact exception counts and rejects obsolete or unscanned exceptions", () => {
    const modules = new Map([
      ["packages/roads/src/a.ts", "export const run = (u: string) => fetch(u);"],
      ["packages/roads/src/clean.ts", "export const ok = true;"],
    ]);

    expect(checkEgressHttp(modules, NO_EXCEPTIONS)).toEqual([
      expect.stringContaining("packages/roads/src/a.ts calls raw fetch"),
    ]);

    expect(
      checkEgressHttp(modules, {
        "raw-fetch": { "packages/roads/src/a.ts": { count: 1, reason: "transport" } },
        "null-island": {},
      }),
    ).toEqual([]);

    expect(
      checkEgressHttp(modules, {
        "raw-fetch": {
          "packages/roads/src/a.ts": { count: 2, reason: "stale" },
          "packages/roads/src/clean.ts": { count: 1, reason: "gone" },
          "packages/roads/src/missing.ts": { count: 1, reason: "deleted" },
        },
        "null-island": {},
      }),
    ).toEqual([
      expect.stringContaining("holds 1 raw-fetch findings; its exception allows 2"),
      "packages/roads/src/clean.ts has no raw-fetch findings any more; remove its exception.",
      "packages/roads/src/missing.ts is listed as a raw-fetch exception but is not scanned.",
    ]);
  });

  it("catches parameter default initializers, fallback expressions, and aliased createRequire HTTP loads", () => {
    const paramDefault = [
      'import { fetch as undiciFetch } from "undici";',
      "export const probe = (url: string, send = undiciFetch) => send(url);",
    ].join("\n");
    expect(
      findEgressHttpFindings(paramDefault, "packages/ingest-framework/src/download.ts"),
    ).toHaveLength(2);

    const fallbackExpr = [
      'import { fetch as undiciFetch } from "undici";',
      "export function sendWithFallback(url: string, options: { send?: typeof undiciFetch }) {",
      "  const send = options.send ?? undiciFetch;",
      "  return send(url);",
      "}",
    ].join("\n");
    expect(
      findEgressHttpFindings(fallbackExpr, "packages/ingest-framework/src/download.ts"),
    ).toHaveLength(2);

    const aliasedCreateRequire = [
      'import { createRequire as make } from "node:module";',
      "const req = make(import.meta.url);",
      'const https = req("node:https");',
      "export { https };",
    ].join("\n");
    expect(findEgressHttpFindings(aliasedCreateRequire, "packages/roads/src/bad.ts")).toEqual([
      expect.objectContaining({ rule: "raw-fetch", line: 3 }),
    ]);
  });
});
