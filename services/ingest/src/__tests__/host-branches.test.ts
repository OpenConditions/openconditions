import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { expect, it } from "vitest";
import { bindOrdinary, slotOf } from "../domains.js";
import { SLOTS } from "../importers/registry.js";
import { REPO_CATALOG, testFeed } from "./helpers/catalog.js";
import { slot } from "./helpers/river.js";

/**
 * What the host still decides by the name of a format or a feed. Everything
 * else it learns from a slot's descriptor, a feed's reviewed definition or what
 * a decode states, so a format can be added or changed without it. An entry
 * stays only for a check that must not be a reader's to answer.
 */
const NAMED_IN_HOST: Readonly<Record<string, string>> = {
  "services/ingest/src/domains.ts bound.slot.id":
    "checks that a copied feed still names the ordinary slot bound by its release",
  "services/ingest/src/scheduler.ts fintraffic-tms":
    "authorizes the nightly requests for one publisher's sensor constants, which the review lists apart",
  "services/ingest/src/pipeline/trusted-checks.ts hazards/jma-xml":
    "checks JMA's lifecycle, rights and shared download account before a state is stored",
  "services/ingest/src/pipeline/trusted-checks.ts hazards/geonet":
    "checks GeoNet's coverage, revisions and withdrawals before a state is stored",
  "services/ingest/src/ops/qualify-irve.ts fr-irve-charging":
    "the command is the check of this feed",
  "services/ingest/src/ops/smoke-road-restrictions.ts fi-digitraffic-events":
    "the command runs for reviewed sources alone",
  "services/ingest/src/ops/smoke-road-restrictions.ts nl-ndw-events":
    "the command runs for reviewed sources alone",
  "scripts/qualify-pun.ts it-agid-pun-charging": "the command is the check of this feed",
};

const ROOT = join(import.meta.dirname, "../../../..");
const HOST = ["services/ingest/src", "packages/ingest-framework/src", "packages/storage/src"];
const HOST_SCRIPTS = ["feeds-check", "qualify-pun", "qualify-irve", "smoke-road-restrictions"];

function hostFiles(): string[] {
  return [
    ...HOST.flatMap((directory) =>
      readdirSync(join(ROOT, directory), { recursive: true, encoding: "utf8" })
        .filter((file) => file.endsWith(".ts") && !file.endsWith(".test.ts"))
        .filter((file) => !/(?:^|\/)__tests__\/|^importers\/child\//.test(file))
        .map((file) => `${directory}/${file}`),
    ),
    ...HOST_SCRIPTS.map((name) => `scripts/${name}.ts`),
  ];
}

/** The formats a file compares `.format` with, and the slots and catalogue feeds it names. */
function namesIn(source: string, path: string, names: ReadonlySet<string>): string[] {
  const found = new Set<string>();
  const isFormat = (node: ts.Node) =>
    (ts.isPropertyAccessExpression(node) && node.name.text === "format") ||
    (ts.isIdentifier(node) && node.text === "format");
  const text = (node: ts.Node) => (ts.isStringLiteralLike(node) ? node.text : undefined);
  const visit = (node: ts.Node): void => {
    if (ts.isBinaryExpression(node) && /^[!=]==?$/.test(node.operatorToken.getText())) {
      const { left, right } = node;
      for (const [one, other] of [
        [left, right],
        [right, left],
      ] as const) {
        if (isFormat(one)) found.add(text(other) ?? other.getText());
      }
    } else if (ts.isSwitchStatement(node) && isFormat(node.expression)) {
      for (const clause of node.caseBlock.clauses) {
        if (ts.isCaseClause(clause)) found.add(text(clause.expression) ?? "computed");
      }
    } else if (ts.isStringLiteralLike(node) && names.has(node.text)) found.add(node.text);
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile(path, source, ts.ScriptTarget.ESNext, true));
  return [...found];
}

it("names a format or a feed only where it is listed, with the reason", () => {
  const feeds = [...REPO_CATALOG.feeds, ...REPO_CATALOG.disabled].map((feed) => feed.id);
  const names = new Set([...feeds, ...SLOTS.keys()]);
  const found = hostFiles().flatMap((path) =>
    namesIn(readFileSync(join(ROOT, path), "utf8"), path, names).map((name) => `${path} ${name}`),
  );
  expect(found.sort()).toEqual(Object.keys(NAMED_IN_HOST).sort());
});

it("sees a comparison in either order, a switch and a feed's id", () => {
  const source = `
    if (feed.format === "a" || "b" !== src.format) {}
    switch (format) { case "c": break; }
    const only = "xx-test-feed";`;
  expect(namesIn(source, "x.ts", new Set(["xx-test-feed"])).sort()).toEqual([
    "a",
    "b",
    "c",
    "xx-test-feed",
  ]);
});

it("uses a bound slot only while the copied feed still has its domain and format", () => {
  const feed = testFeed({ format: slot.id });
  bindOrdinary(feed, slot);
  expect(slotOf({ ...feed })).toBe(slot);
  expect(() => slotOf({ ...feed, format: "other-format" })).toThrow(/unknown roads format/);
  expect(() => slotOf({ ...feed, domain: "parking" })).toThrow(/unknown parking format/);
});
