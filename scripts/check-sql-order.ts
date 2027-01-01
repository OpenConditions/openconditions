/**
 * SQL ordering policy gate.
 *
 * PostgreSQL resolves a bare name in `ORDER BY` to the output column of that
 * name first. A query that selects `version::text AS version` and orders by
 * `version` therefore sorts the text: 10 comes before 9, and a page continued
 * by comparing the numbers skips what lies between. So a statement that casts
 * a column to text under the column's own name has to order by the column
 * through its table (`o.version`).
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { scriptKindForFile } from "./lib/typescript-ast.ts";

const ROOT = fileURLToPath(new URL("../", import.meta.url));

/** Holds the statements this check is to find. */
const OWN_TEST = "scripts/__tests__/check-sql-order.test.ts";

export interface SqlOrderFinding {
  file: string;
  line: number;
  name: string;
}

const TEXT_ALIAS = /::\s*text(?:\s+COLLATE\s+"\w+")?\s+AS\s+"?(\w+)"?/gi;
const ORDER_BY = /\bORDER\s+BY\s+/gi;
const AFTER_ORDER = /\b(?:LIMIT|OFFSET|FETCH|FOR|ROWS|RANGE|GROUPS|UNION|RETURNING)\b|;/i;

/** What one `ORDER BY` sorts by: everything up to the end of its clause, split at the top level. */
function sortedBy(sql: string, from: number): string[] {
  const items: string[] = [];
  let depth = 0;
  let start = from;
  let end = from;
  for (; end < sql.length; end += 1) {
    const c = sql[end];
    if (c === "(") depth += 1;
    else if (c === ")") {
      if (depth === 0) break;
      depth -= 1;
    } else if (c === "," && depth === 0) {
      items.push(sql.slice(start, end));
      start = end + 1;
    }
  }
  items.push(sql.slice(start, end));
  const last = items.findIndex((item) => AFTER_ORDER.test(item));
  if (last === -1) return items;
  return [...items.slice(0, last), (items[last] as string).split(AFTER_ORDER)[0] as string];
}

/** The names one statement orders by though it gives them to a text. */
export function textOrderedNames(sql: string): { name: string; index: number }[] {
  const aliases = new Set([...sql.matchAll(TEXT_ALIAS)].map((m) => m[1]?.toLowerCase()));
  if (aliases.size === 0) return [];
  return [...sql.matchAll(ORDER_BY)].flatMap((match) =>
    sortedBy(sql, match.index + match[0].length).flatMap((item) => {
      const name = /^\s*"?(\w+)"?\s*(?:$|ASC\b|DESC\b|NULLS\b|[`"'])/i
        .exec(item)?.[1]
        ?.toLowerCase();
      return name !== undefined && aliases.has(name) ? [{ name, index: match.index }] : [];
    }),
  );
}

const isSql = (file: string) => file.endsWith(".sql");

export function findSqlOrderFindings(file: string, source: string): SqlOrderFinding[] {
  if (!/::\s*text/i.test(source) || !/ORDER\s+BY/i.test(source)) return [];
  const findings: SqlOrderFinding[] = [];
  const note = (sql: string, offset: number) => {
    for (const { name, index } of textOrderedNames(sql)) {
      const line = source.slice(0, offset + index).split("\n").length;
      if (!findings.some((f) => f.line === line && f.name === name)) {
        findings.push({ file, line, name });
      }
    }
  };
  if (isSql(file)) {
    let offset = 0;
    for (const statement of source.split("--> statement-breakpoint")) {
      note(statement, offset);
      offset += statement.length + "--> statement-breakpoint".length;
    }
    return findings;
  }
  const tree = ts.createSourceFile(
    file,
    source,
    ts.ScriptTarget.Latest,
    true,
    scriptKindForFile(file),
  );
  const visit = (node: ts.Node): void => {
    if (ts.isStringLiteralLike(node) || ts.isTemplateExpression(node)) {
      note(node.getText(tree), node.getStart(tree));
    }
    ts.forEachChild(node, visit);
  };
  visit(tree);
  return findings;
}

function main(): void {
  const files = execFileSync(
    "git",
    ["ls-files", "--cached", "--others", "--exclude-standard", "*.ts", "*.mts", "*.mjs", "*.sql"],
    { cwd: ROOT, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
  )
    .split("\n")
    .filter((file) => file !== "" && !file.includes("/fixtures/") && file !== OWN_TEST);
  const findings = files.flatMap((file) => {
    try {
      return findSqlOrderFindings(file, readFileSync(join(ROOT, file), "utf8"));
    } catch (err) {
      // Listed by git and deleted in the working tree.
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw err;
    }
  });
  if (findings.length === 0) {
    console.log("SQL order check: OK");
    return;
  }
  for (const { file, line, name } of findings) {
    console.error(
      `${file}:${line}: ORDER BY ${name} sorts the text selected AS ${name}; name the column through its table`,
    );
  }
  process.exitCode = 1;
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
