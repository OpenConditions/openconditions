/**
 * Egress HTTP & null-island coordinate policy gate.
 *
 * Enforces two static invariants over production TypeScript sources in
 * `packages/`, `services/`, and `integrations/`:
 * 1. `raw-fetch`: Production modules must not call global `fetch` or import raw
 *    HTTP clients (`undici`, `node:http`, `node:https`, `node:http2`, `axios`,
 *    `got`, `node-fetch`) directly — route outbound traffic through
 *    `guardedFetch` / `assertPublicUrl` in `@openconditions/ingest-framework`
 *    (or `ctx.http` in OpenMapX integrations). Every legitimate transport
 *    primitive carries an exact count-checked exception below.
 * 2. `null-island`: Production parsers/services must not default a latitude or
 *    longitude coordinate to `0` (`lat ?? 0`, `lon || 0`), which silently places
 *    invalid records at 0° N 0° E.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const ROOT = fileURLToPath(new URL("../", import.meta.url));

export type EgressHttpRule = "raw-fetch" | "null-island";

export interface EgressHttpFinding {
  rule: EgressHttpRule;
  line: number;
  text: string;
}

export interface EgressHttpException {
  count: number;
  reason: string;
}

export type EgressHttpExceptions = Record<EgressHttpRule, Record<string, EgressHttpException>>;

const HTTP_MODULES = new Set([
  "node:http",
  "node:https",
  "node:http2",
  "http",
  "https",
  "http2",
  "undici",
  "axios",
  "got",
  "node-fetch",
]);

const GLOBAL_RECEIVERS = new Set(["globalThis", "global", "window", "self"]);
const COORDINATE_NAME =
  /^(?:lat|lon|lng|latitude|longitude)$|(?:^|_)(?:lat|lon|lng|latitude|longitude)(?:$|_)|(?:[a-z](?:Lat|Lon|Lng|Latitude|Longitude))$/;

const SKIP_DIRS = new Set([
  "node_modules",
  "dist",
  "build",
  "coverage",
  ".turbo",
  ".sdk",
  "__tests__",
  "__fixtures__",
  "fixtures",
  "golden",
  "drizzle",
]);

const SKIP_PACKAGE_PREFIXES = [
  "packages/conformance/",
  "packages/test-database/",
  "integrations/acceptance/",
];

export const EGRESS_HTTP_EXCEPTIONS: EgressHttpExceptions = {
  "raw-fetch": {
    "packages/ingest-framework/src/auth.ts": {
      count: 1,
      reason: "Imports undici fetch as default transport inside OAuth/token helper.",
    },
    "packages/ingest-framework/src/download.ts": {
      count: 1,
      reason: "Imports undici fetch as default transport for guarded download helper.",
    },
    "packages/ingest-framework/src/egress.ts": {
      count: 1,
      reason: "Canonical SSRF + DNS-pinning egress guard wrapping undici Agent/fetch.",
    },
    "packages/openlr/src/client.ts": {
      count: 1,
      reason: "Calls configured internal openlr-resolver endpoint with deadline and byte cap.",
    },
    "services/ingest/src/index.ts": {
      count: 1,
      reason: "Wires undici fetch into the guarded egress transport stack at service boot.",
    },
    "services/ingest/src/ops/feed-auth.ts": {
      count: 1,
      reason: "Operator CLI helper wiring undici fetch into guarded auth probe.",
    },
    "services/ingest/src/ops/smoke-road-restrictions.ts": {
      count: 1,
      reason: "Operator smoke CLI querying a local disposable ingest server.",
    },
    "services/ingest/src/scheduler.ts": {
      count: 1,
      reason: "Wires undici fetch into the guarded feed fetch pipeline.",
    },
  },
  "null-island": {},
};

const ADVICE: Readonly<Record<EgressHttpRule, string>> = {
  "raw-fetch":
    "calls raw fetch or imports an HTTP library. Route outbound requests through guardedFetch / assertPublicUrl in @openconditions/ingest-framework (or an injected fetch transport).",
  "null-island":
    "defaults a coordinate to zero. Reject or omit invalid coordinates instead of placing records at 0° N 0° E.",
};

function isShadowingNode(node: ts.Node): boolean {
  return (
    ts.isBlock(node) ||
    ts.isFunctionLike(node) ||
    ts.isForStatement(node) ||
    ts.isForInStatement(node) ||
    ts.isForOfStatement(node) ||
    ts.isCatchClause(node) ||
    ts.isSourceFile(node)
  );
}

function collectShadowedBindings(node: ts.Node): Set<string> {
  const names = new Set<string>();
  const addBindingName = (name: ts.BindingName): void => {
    if (ts.isIdentifier(name)) names.add(name.text);
    else {
      for (const el of name.elements) {
        if (ts.isBindingElement(el)) addBindingName(el.name);
      }
    }
  };
  if (ts.isFunctionLike(node)) {
    for (const param of node.parameters) addBindingName(param.name);
  }
  if (ts.isCatchClause(node) && node.variableDeclaration) {
    addBindingName(node.variableDeclaration.name);
  }
  const collectStatements = (stmts: ts.NodeArray<ts.Statement>) => {
    for (const stmt of stmts) {
      if (ts.isVariableStatement(stmt)) {
        for (const decl of stmt.declarationList.declarations) addBindingName(decl.name);
      } else if (ts.isFunctionDeclaration(stmt) && stmt.name) {
        names.add(stmt.name.text);
      } else if (
        ts.isImportDeclaration(stmt) &&
        stmt.importClause &&
        !stmt.importClause.isTypeOnly
      ) {
        if (stmt.importClause.name) names.add(stmt.importClause.name.text);
        const bindings = stmt.importClause.namedBindings;
        if (bindings && ts.isNamespaceImport(bindings)) names.add(bindings.name.text);
        else if (bindings && ts.isNamedImports(bindings)) {
          for (const spec of bindings.elements) {
            if (!spec.isTypeOnly) names.add(spec.name.text);
          }
        }
      }
    }
  };
  if (ts.isSourceFile(node) || ts.isBlock(node)) collectStatements(node.statements);
  if (
    (ts.isForStatement(node) || ts.isForInStatement(node) || ts.isForOfStatement(node)) &&
    node.initializer &&
    ts.isVariableDeclarationList(node.initializer)
  ) {
    for (const decl of node.initializer.declarations) addBindingName(decl.name);
  }
  return names;
}

function isGlobalFetchReference(id: ts.Identifier, fetchShadowDepth: number): boolean {
  if (id.text !== "fetch" || fetchShadowDepth > 0) return false;
  const parent = id.parent;
  if (!parent) return false;
  if (ts.isPropertyAccessExpression(parent) && parent.name === id) {
    return false;
  }
  if (
    (ts.isPropertyAssignment(parent) && parent.name === id) ||
    (ts.isMethodDeclaration(parent) && parent.name === id) ||
    (ts.isMethodSignature(parent) && parent.name === id) ||
    (ts.isPropertySignature(parent) && parent.name === id) ||
    (ts.isPropertyDeclaration(parent) && parent.name === id) ||
    (ts.isParameter(parent) && parent.name === id) ||
    (ts.isVariableDeclaration(parent) && parent.name === id) ||
    (ts.isFunctionDeclaration(parent) && parent.name === id) ||
    (ts.isBindingElement(parent) && (parent.name === id || parent.propertyName === id)) ||
    ts.isImportSpecifier(parent) ||
    ts.isExportSpecifier(parent) ||
    ts.isTypeReferenceNode(parent) ||
    ts.isTypeQueryNode(parent)
  ) {
    return false;
  }
  let ancestor: ts.Node | undefined = parent;
  while (ancestor) {
    if (ts.isTypeNode(ancestor)) return false;
    ancestor = ancestor.parent;
  }
  return true;
}

function importsHttpModule(node: ts.Node): boolean {
  if (ts.isImportDeclaration(node)) {
    if (node.importClause?.isTypeOnly) return false;
    const named = node.importClause?.namedBindings;
    if (named && ts.isNamedImports(named) && named.elements.length > 0) {
      if (!node.importClause?.name && named.elements.every((el) => el.isTypeOnly)) return false;
    }
    return (
      ts.isStringLiteralLike(node.moduleSpecifier) && HTTP_MODULES.has(node.moduleSpecifier.text)
    );
  }
  if (ts.isExportDeclaration(node)) {
    if (node.isTypeOnly) return false;
    if (
      node.exportClause &&
      ts.isNamedExports(node.exportClause) &&
      node.exportClause.elements.length > 0 &&
      node.exportClause.elements.every((el) => el.isTypeOnly)
    ) {
      return false;
    }
    return (
      node.moduleSpecifier !== undefined &&
      ts.isStringLiteralLike(node.moduleSpecifier) &&
      HTTP_MODULES.has(node.moduleSpecifier.text)
    );
  }
  if (ts.isImportEqualsDeclaration(node)) {
    return (
      !node.isTypeOnly &&
      ts.isExternalModuleReference(node.moduleReference) &&
      ts.isStringLiteralLike(node.moduleReference.expression) &&
      HTTP_MODULES.has(node.moduleReference.expression.text)
    );
  }
  if (ts.isCallExpression(node)) {
    const isDynamic = node.expression.kind === ts.SyntaxKind.ImportKeyword;
    const isRequire = ts.isIdentifier(node.expression) && node.expression.text === "require";
    const arg = node.arguments[0];
    return (
      (isDynamic || isRequire) &&
      arg !== undefined &&
      ts.isStringLiteralLike(arg) &&
      HTTP_MODULES.has(arg.text)
    );
  }
  return false;
}

function lastName(expr: ts.Expression): string | undefined {
  if (ts.isParenthesizedExpression(expr)) return lastName(expr.expression);
  if (ts.isIdentifier(expr)) return expr.text;
  if (ts.isPropertyAccessExpression(expr)) return expr.name.text;
  if (ts.isElementAccessExpression(expr) && ts.isStringLiteralLike(expr.argumentExpression)) {
    return expr.argumentExpression.text;
  }
  return undefined;
}

export function findEgressHttpFindings(source: string, filePath: string): EgressHttpFinding[] {
  const kind = filePath.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const parsed = ts.createSourceFile(filePath, source, ts.ScriptTarget.ESNext, true, kind);
  const findings: EgressHttpFinding[] = [];
  const record = (rule: EgressHttpRule, node: ts.Node) => {
    const { line } = parsed.getLineAndCharacterOfPosition(node.getStart(parsed));
    const text = node.getText(parsed).replace(/\s+/g, " ").slice(0, 90);
    findings.push({ rule, line: line + 1, text });
  };

  const visit = (node: ts.Node, fetchShadowDepth: number): void => {
    let nextDepth = fetchShadowDepth;
    if (isShadowingNode(node)) {
      const shadowed = collectShadowedBindings(node);
      if (shadowed.has("fetch")) nextDepth += 1;
    }

    if (ts.isIdentifier(node) && isGlobalFetchReference(node, nextDepth)) {
      record("raw-fetch", node.parent);
    }
    if (
      importsHttpModule(node) ||
      (((ts.isPropertyAccessExpression(node) && node.name.text === "fetch") ||
        (ts.isElementAccessExpression(node) &&
          ts.isStringLiteralLike(node.argumentExpression) &&
          node.argumentExpression.text === "fetch")) &&
        ts.isIdentifier(node.expression) &&
        GLOBAL_RECEIVERS.has(node.expression.text))
    ) {
      record("raw-fetch", node);
    }
    if (
      ts.isBinaryExpression(node) &&
      (node.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken ||
        node.operatorToken.kind === ts.SyntaxKind.BarBarToken) &&
      ts.isNumericLiteral(node.right) &&
      Number(node.right.text) === 0
    ) {
      let operand = node.left;
      while (
        ts.isBinaryExpression(operand) &&
        (operand.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken ||
          operand.operatorToken.kind === ts.SyntaxKind.BarBarToken)
      ) {
        operand = operand.right;
      }
      const name = lastName(operand);
      if (name !== undefined && COORDINATE_NAME.test(name)) record("null-island", node);
    }
    ts.forEachChild(node, (child) => visit(child, nextDepth));
  };

  visit(parsed, 0);
  return findings;
}

export function checkEgressHttp(
  modules: ReadonlyMap<string, string>,
  exceptions: EgressHttpExceptions,
): string[] {
  const failures: string[] = [];
  const counts = new Map<string, EgressHttpFinding[]>();
  for (const [path, text] of modules) {
    for (const finding of findEgressHttpFindings(text, path)) {
      const key = `${finding.rule}\0${path}`;
      counts.set(key, [...(counts.get(key) ?? []), finding]);
    }
  }
  for (const [key, findings] of counts) {
    const [rule, path] = key.split("\0") as [EgressHttpRule, string];
    const exception = exceptions[rule][path];
    if (exception?.count === findings.length) continue;
    const where = findings.map((f) => `  ${path}:${f.line}  ${f.text}`).join("\n");
    failures.push(
      exception
        ? `${path} holds ${findings.length} ${rule} findings; its exception allows ${exception.count}. Update the exception only if every finding still matches its reason.\n${where}`
        : `${path} ${ADVICE[rule]}\n${where}`,
    );
  }
  for (const rule of Object.keys(exceptions) as EgressHttpRule[]) {
    for (const path of Object.keys(exceptions[rule])) {
      if (!modules.has(path)) {
        failures.push(`${path} is listed as a ${rule} exception but is not scanned.`);
      } else if (!counts.has(`${rule}\0${path}`)) {
        failures.push(`${path} has no ${rule} findings any more; remove its exception.`);
      }
    }
  }
  return failures;
}

function collectProductionModules(root: string): Map<string, string> {
  const modules = new Map<string, string>();
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) walk(join(dir, entry.name));
        continue;
      }
      if (!/\.(?:ts|tsx)$/.test(entry.name) || entry.name.endsWith(".d.ts")) continue;
      if (
        entry.name.endsWith(".test.ts") ||
        entry.name.endsWith(".test.tsx") ||
        entry.name.endsWith(".integration.ts")
      ) {
        continue;
      }
      const abs = join(dir, entry.name);
      const rel = relative(root, abs).split(sep).join("/");
      if (!rel.includes("/src/")) continue;
      if (SKIP_PACKAGE_PREFIXES.some((prefix) => rel.startsWith(prefix))) continue;
      modules.set(rel, readFileSync(abs, "utf8"));
    }
  };
  for (const top of ["packages", "services", "integrations"]) {
    walk(join(root, top));
  }
  return modules;
}

function main(): void {
  const modules = collectProductionModules(ROOT);
  const failures = checkEgressHttp(modules, EGRESS_HTTP_EXCEPTIONS);
  if (failures.length > 0) {
    console.error("Egress HTTP check failed:");
    for (const failure of failures) console.error(`- ${failure}`);
    console.error(
      "Fix: Route outbound requests through guardedFetch / assertPublicUrl in @openconditions/ingest-framework (or an injected fetch transport), and never default invalid coordinates to 0. Only add a scoped exception in scripts/check-egress-http.ts for low-level transport primitives.",
    );
    process.exitCode = 1;
    return;
  }
  const listed = Object.values(EGRESS_HTTP_EXCEPTIONS).reduce(
    (sum, entries) => sum + Object.keys(entries).length,
    0,
  );
  console.log(`✓ egress HTTP check passed: ${modules.size} modules, ${listed} listed exceptions`);
}

const entrypoint = process.argv[1] ? resolve(process.argv[1]) : undefined;
if (entrypoint === fileURLToPath(import.meta.url)) main();
