import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { expect, it } from "vitest";
import { REPO_CATALOG } from "./helpers/catalog.js";

/**
 * What the host still decides by the name of a format or a feed. Everything
 * else it learns from a slot's descriptor, a feed's reviewed definition or what
 * a decode states, so a format can be added or changed without it. An entry
 * stays only for a check that must not be a reader's to answer.
 */
const NAMED_IN_HOST: Readonly<Record<string, string>> = {
  "services/ingest/src/scheduler.ts fintraffic-tms":
    "authorizes the nightly requests for one publisher's sensor constants, which the review lists apart",
  // Hazard sessions: the task that moves their acquisition to the importer contract removes these.
  "services/ingest/src/pipeline/run.ts geonet": "SESSION TASK: GeoNet's own acquisition",
  "services/ingest/src/pipeline/run.ts jma-xml": "SESSION TASK: JMA's own acquisition",
  "packages/ingest-framework/src/fetch-special.ts cap": "SESSION TASK: SMN's rolling bulletin",
  // The catalogue's monitor: why it leaves a feed unprobed, which is no fact of the format.
  "scripts/feeds-check.ts pun": "a probe would spend the mirror's shared daily budget",
  "scripts/feeds-check.ts jma-xml": "a probe would spend JMA's shared download account",
  "scripts/feeds-check.ts geonet": "is probed through its session, which has no plain endpoint",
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

/** The formats a file compares `.format` with, and the catalogue feeds it names. */
function namesIn(source: string, path: string, feeds: ReadonlySet<string>): string[] {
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
    } else if (ts.isStringLiteralLike(node) && feeds.has(node.text)) found.add(node.text);
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile(path, source, ts.ScriptTarget.ESNext, true));
  return [...found];
}

it("names a format or a feed only where it is listed, with the reason", () => {
  const feeds = new Set([...REPO_CATALOG.feeds, ...REPO_CATALOG.disabled].map((feed) => feed.id));
  const found = hostFiles().flatMap((path) =>
    namesIn(readFileSync(join(ROOT, path), "utf8"), path, feeds).map((name) => `${path} ${name}`),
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
