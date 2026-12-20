/**
 * Code-hygiene policy gate.
 *
 * Uses the TypeScript parser AST (so string literals, interpolated template
 * literals, regex literals, and JSX text are never misreported) to
 * deterministically enforce two hygiene invariants:
 * 1. No banner divider comments (`// ----` or `// ====`).
 * 2. No stale `eslint-disable` directives (this repository uses Biome).
 */
import { execFileSync } from "node:child_process";
import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const ROOT = fileURLToPath(new URL("../", import.meta.url));

export type CodeHygieneRule = "divider-comment" | "eslint-disable";

export interface CodeHygieneFinding {
  file: string;
  line: number;
  rule: CodeHygieneRule;
  snippet: string;
}

const SCANNED_PREFIXES = ["packages/", "services/", "integrations/", "scripts/"] as const;
const SCANNED_EXTENSIONS = [".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".mts"] as const;

const DIVIDER_COMMENT_PATTERN = /^\/\/\s*[-=─═]{4,}/;
const ESLINT_DISABLE_PATTERN = /(?:\/\/|\/\*)\s*eslint-disable(?:-next-line|-line)?\b/;

function normalizePath(file: string): string {
  return file.replaceAll("\\", "/");
}

function isInScope(file: string): boolean {
  const normalized = normalizePath(file);
  if (!SCANNED_PREFIXES.some((prefix) => normalized.startsWith(prefix))) return false;
  if (!SCANNED_EXTENSIONS.some((ext) => normalized.endsWith(ext))) return false;
  if (normalized.endsWith(".d.ts")) return false;
  if (
    normalized.includes("/__fixtures__/") ||
    normalized.includes("/fixtures/") ||
    normalized.includes("/golden/") ||
    normalized.includes("/generated/") ||
    normalized.includes(".generated.")
  ) {
    return false;
  }
  return true;
}

function buildLineStarts(source: string): number[] {
  const starts = [0];
  for (let index = 0; index < source.length; index++) {
    if (source.charCodeAt(index) === 10) starts.push(index + 1);
  }
  return starts;
}

function lineForOffset(lineStarts: readonly number[], offset: number): number {
  let low = 0;
  let high = lineStarts.length - 1;
  while (low < high) {
    const mid = (low + high + 1) >> 1;
    if ((lineStarts[mid] ?? 0) <= offset) low = mid;
    else high = mid - 1;
  }
  return low + 1;
}

function isWholeLineStart(source: string, lineStart: number, tokenStart: number): boolean {
  for (let index = lineStart; index < tokenStart; index++) {
    const ch = source.charCodeAt(index);
    if (ch !== 32 && ch !== 9) return false;
  }
  return true;
}

function scriptKindForFile(file: string): ts.ScriptKind {
  if (file.endsWith(".tsx")) return ts.ScriptKind.TSX;
  if (file.endsWith(".jsx")) return ts.ScriptKind.JSX;
  if (file.endsWith(".js") || file.endsWith(".mjs") || file.endsWith(".cjs")) {
    return ts.ScriptKind.JS;
  }
  return ts.ScriptKind.TS;
}

export function findCodeHygieneFindings(file: string, source: string): CodeHygieneFinding[] {
  if (!isInScope(file)) return [];
  // Fast prefilter: both rules strictly require either `eslint-disable` or a
  // run of 4+ divider characters somewhere in the file; skipping full AST
  // parsing on files without either is mathematically equivalent and avoids
  // parsing thousands of clean files.
  if (!source.includes("eslint-disable") && !/[-=─═]{4}/.test(source)) return [];
  const sourceFile = ts.createSourceFile(
    file,
    source,
    ts.ScriptTarget.Latest,
    true,
    scriptKindForFile(file),
  );
  const commentsByPos = new Map<number, ts.CommentRange>();
  const collectRanges = (ranges: readonly ts.CommentRange[] | undefined): void => {
    if (!ranges) return;
    for (const range of ranges) {
      if (!commentsByPos.has(range.pos)) commentsByPos.set(range.pos, range);
    }
  };

  const visit = (node: ts.Node, parent?: ts.Node, jsxChildBoundaryEnd?: number): void => {
    const isJsxChildrenList =
      node.kind === ts.SyntaxKind.SyntaxList &&
      parent !== undefined &&
      (ts.isJsxElement(parent) || ts.isJsxFragment(parent));
    const isJsxText = node.kind === ts.SyntaxKind.JsxText;
    const isJsxOpener = ts.isJsxOpeningElement(node) || ts.isJsxOpeningFragment(node);
    const isJsxOpenerCloseToken =
      node.kind === ts.SyntaxKind.GreaterThanToken &&
      parent !== undefined &&
      (ts.isJsxOpeningElement(parent) || ts.isJsxOpeningFragment(parent));
    const atJsxChildBoundary =
      jsxChildBoundaryEnd !== undefined && node.end === jsxChildBoundaryEnd;

    if (!isJsxText && !isJsxChildrenList) {
      collectRanges(ts.getLeadingCommentRanges(source, node.pos));
      if (!isJsxOpener && !isJsxOpenerCloseToken && !atJsxChildBoundary) {
        collectRanges(ts.getTrailingCommentRanges(source, node.end));
      }
    }

    for (const child of node.getChildren(sourceFile)) {
      const nextBoundaryEnd = isJsxChildrenList
        ? child.end
        : atJsxChildBoundary
          ? jsxChildBoundaryEnd
          : undefined;
      visit(child, node, nextBoundaryEnd);
    }
  };

  visit(sourceFile);

  const findings: CodeHygieneFinding[] = [];
  const lineStarts = buildLineStarts(source);
  const sortedRanges = [...commentsByPos.values()].sort((a, b) => a.pos - b.pos);

  for (const range of sortedRanges) {
    const start = range.pos;
    const text = source.slice(range.pos, range.end);
    const line = lineForOffset(lineStarts, start);
    const lineStart = lineStarts[line - 1] ?? 0;

    if (
      range.kind === ts.SyntaxKind.SingleLineCommentTrivia &&
      isWholeLineStart(source, lineStart, start) &&
      DIVIDER_COMMENT_PATTERN.test(text)
    ) {
      findings.push({
        file,
        line,
        rule: "divider-comment",
        snippet: text.trim().slice(0, 80),
      });
    }

    if (ESLINT_DISABLE_PATTERN.test(text)) {
      findings.push({
        file,
        line,
        rule: "eslint-disable",
        snippet: text.trim().slice(0, 80),
      });
    }
  }
  return findings;
}

function listTrackedFiles(root: string): string[] {
  const output = execFileSync("git", ["ls-files", "-z"], {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  return output.split("\0").filter(Boolean);
}

function readRegularFileUtf8(absPath: string): string | null {
  let fd: number;
  try {
    fd = openSync(absPath, constants.O_RDONLY);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "EISDIR" || code === "ENOTDIR") return null;
    throw error;
  }
  try {
    if (!fstatSync(fd).isFile()) return null;
    return readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }
}

export function scanCodeHygiene(root: string = ROOT): CodeHygieneFinding[] {
  const findings: CodeHygieneFinding[] = [];
  for (const file of listTrackedFiles(root)) {
    if (!isInScope(file)) continue;
    const source = readRegularFileUtf8(join(root, file));
    if (source === null) continue;
    findings.push(...findCodeHygieneFindings(file, source));
  }
  return findings;
}

function main(): void {
  const findings = scanCodeHygiene();
  if (findings.length > 0) {
    console.error(`Code-hygiene check failed (${findings.length} finding(s)):`);
    for (const finding of findings) {
      console.error(`  ${finding.file}:${finding.line} [${finding.rule}]: ${finding.snippet}`);
    }
    console.error(
      "Fix: Remove divider comments (`// ----` / `// ====`) — use plain comments or split large files into focused modules — and remove any `eslint-disable` comments by fixing the root cause or using a reasoned `biome-ignore` when genuinely required.",
    );
    process.exitCode = 1;
    return;
  }
  console.log("✓ code-hygiene check passed: 0 divider comments or eslint-disable directives");
}

const entrypoint = process.argv[1] ? resolve(process.argv[1]) : undefined;
if (entrypoint === fileURLToPath(import.meta.url)) main();
