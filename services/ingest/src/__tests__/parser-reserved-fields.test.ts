import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

/**
 * Trust-boundary guard: the commons provenance/privacy fields are set in exactly
 * ONE place, the write seam (`sealRecord`, run by the storage writer when it
 * seals a draft). A parser that assigns one of them — directly
 * or via an object literal — would smuggle authority past the seam, so this test
 * scans every parser/catalog source under packages/roads/src and fails if any of
 * them writes a statically named reserved field.
 */
const RESERVED = [
  "instanceId",
  "canonicalId",
  "privacyClass",
  "kAnonymity",
  "dpEpsilon",
  "dpDelta",
] as const;

const fields = new Set<string>(RESERVED);

function reservedLines(src: string): number[] {
  const file = ts.createSourceFile("parser.ts", src, ts.ScriptTarget.Latest);
  const lines = new Set<number>();
  function check(name: ts.Node) {
    if (ts.isComputedPropertyName(name)) {
      if (!ts.isStringLiteralLike(name.expression)) return;
      name = name.expression;
    }
    if ((ts.isIdentifier(name) || ts.isStringLiteralLike(name)) && fields.has(name.text)) {
      lines.add(file.getLineAndCharacterOfPosition(name.getStart(file)).line + 1);
    }
  }
  function visit(node: ts.Node) {
    if (ts.isPropertyAssignment(node) || ts.isShorthandPropertyAssignment(node)) {
      check(node.name);
    } else if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
      node.operatorToken.kind <= ts.SyntaxKind.LastAssignment
    ) {
      let target: ts.Expression = node.left;
      while (ts.isParenthesizedExpression(target)) target = target.expression;
      if (ts.isPropertyAccessExpression(target)) check(target.name);
      else if (
        ts.isElementAccessExpression(target) &&
        ts.isStringLiteralLike(target.argumentExpression)
      )
        check(target.argumentExpression);
      else check(target);
    }
    ts.forEachChild(node, visit);
  }
  visit(file);
  return [...lines];
}

const ROADS_SRC = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../../../../packages/roads/src",
);

/**
 * Only test files may legitimately name a reserved field. model.ts/types.ts are
 * NOT exempt: the roads model declares none of these fields, so it must stay
 * clean too — the write seam is the one writer.
 */
function isAllowlisted(path: string): boolean {
  return path.includes("__tests__") || path.includes(".test.");
}

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(full));
    else if (entry.name.endsWith(".ts")) out.push(full);
  }
  return out;
}

describe("parsers never assign commons provenance fields", () => {
  it("detects reserved fields in literals and assignment targets across lines", () => {
    expect(
      reservedLines(`const draft = {
        "canonicalId": "id",
        privacyClass,
        ["dpDelta"]: 0,
      };
      draft.instanceId
        = "mine";
      draft[
        "kAnonymity"
      ] += 1;
      dpEpsilon = 1;`),
    ).toEqual([2, 3, 4, 6, 9, 11]);
  });

  it("allows reads, comparisons, comments, strings and type annotations", () => {
    expect(
      reservedLines(`// privacyClass = 0
      const example = 'instanceId: 1';
      type Draft = { canonicalId: string };
      if (row.privacyClass === value && row["dpDelta"] == 0) read(row.kAnonymity);
      const { dpEpsilon } = row;`),
    ).toEqual([]);
  });

  it("no packages/roads/src parser names a reserved field on an assignment/literal", () => {
    const offenders: string[] = [];
    for (const file of walk(ROADS_SRC)) {
      if (isAllowlisted(file)) continue;
      const src = readFileSync(file, "utf8");
      const lines = src.split(/\r?\n/);
      for (const line of reservedLines(src))
        offenders.push(`${file}:${line}  ${lines[line - 1]!.trim()}`);
    }
    expect(
      offenders,
      `A parser assigns a reserved commons field. These are set centrally when the ` +
        `writer seals a draft (sealRecord in @openconditions/model), never by a parser:\n` +
        offenders.join("\n"),
    ).toEqual([]);
  });
});
