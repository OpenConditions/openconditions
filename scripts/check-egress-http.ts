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
      count: 2,
      reason:
        "Canonical SSRF + DNS-pinning egress guard importing undici Agent/fetch and invoking its pinned baseFetch.",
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

const MODULE_BUILTINS = new Set(["module", "node:module"]);

type BindingKind =
  | "shadowed"
  | "global-object"
  | "global-fetch"
  | "http-module"
  | "http-specifier"
  | "module-namespace"
  | "create-require-fn"
  | "require-fn";
type ScopeMap = ReadonlyMap<string, BindingKind>;

const NUMERIC_CONVERTERS = new Set(["Number", "parseFloat", "parseInt"]);

function unwrapExpression(expr: ts.Expression): ts.Expression {
  let current = expr;
  for (;;) {
    if (
      ts.isParenthesizedExpression(current) ||
      ts.isAsExpression(current) ||
      ts.isTypeAssertionExpression(current) ||
      ts.isSatisfiesExpression(current) ||
      ts.isNonNullExpression(current)
    ) {
      current = current.expression;
      continue;
    }
    return current;
  }
}

function isInTypeContext(node: ts.Node): boolean {
  let ancestor: ts.Node | undefined = node.parent;
  while (ancestor) {
    if (ts.isTypeNode(ancestor)) return true;
    ancestor = ancestor.parent;
  }
  return false;
}

function isShadowingNode(node: ts.Node): boolean {
  return (
    ts.isBlock(node) ||
    ts.isFunctionLike(node) ||
    ts.isForStatement(node) ||
    ts.isForInStatement(node) ||
    ts.isForOfStatement(node) ||
    ts.isCatchClause(node) ||
    ts.isCaseClause(node) ||
    ts.isDefaultClause(node) ||
    ts.isModuleBlock(node) ||
    ts.isSourceFile(node)
  );
}

function bindPatternNames(
  name: ts.BindingName,
  kind: BindingKind,
  scope: Map<string, BindingKind>,
): void {
  if (ts.isIdentifier(name)) {
    scope.set(name.text, kind);
  } else {
    for (const el of name.elements) {
      if (ts.isBindingElement(el)) bindPatternNames(el.name, kind, scope);
    }
  }
}

function bindingElementPropertyKey(el: ts.BindingElement): string | undefined {
  if (el.propertyName === undefined) {
    return ts.isIdentifier(el.name) ? el.name.text : undefined;
  }
  if (ts.isIdentifier(el.propertyName) || ts.isStringLiteralLike(el.propertyName)) {
    return el.propertyName.text;
  }
  if (ts.isComputedPropertyName(el.propertyName)) {
    const inner = unwrapExpression(el.propertyName.expression);
    if (ts.isStringLiteralLike(inner)) return inner.text;
  }
  return undefined;
}

function isModuleBuiltinLoadCall(expr: ts.Expression, scope: ScopeMap): boolean {
  const inner = unwrapExpression(expr);
  if (ts.isAwaitExpression(inner)) return isModuleBuiltinLoadCall(inner.expression, scope);
  if (!ts.isCallExpression(inner)) return false;
  const callee = unwrapExpression(inner.expression);
  const isDynamic = inner.expression.kind === ts.SyntaxKind.ImportKeyword;
  const isRequire =
    ts.isIdentifier(callee) &&
    (callee.text === "require"
      ? scope.get("require") !== "shadowed"
      : scope.get(callee.text) === "require-fn");
  const arg = inner.arguments[0];
  return (
    (isDynamic || isRequire) &&
    arg !== undefined &&
    ts.isStringLiteralLike(arg) &&
    MODULE_BUILTINS.has(arg.text)
  );
}

function isModuleNamespaceExpr(expr: ts.Expression, scope: ScopeMap): boolean {
  const inner = unwrapExpression(expr);
  if (isModuleBuiltinLoadCall(inner, scope)) return true;
  return ts.isIdentifier(inner) && scope.get(inner.text) === "module-namespace";
}

function isCreateRequireFnExpr(expr: ts.Expression, scope: ScopeMap): boolean {
  const inner = unwrapExpression(expr);
  if (ts.isIdentifier(inner) && scope.get(inner.text) === "create-require-fn") return true;
  if (ts.isPropertyAccessExpression(inner) && inner.name.text === "createRequire") {
    return isModuleNamespaceExpr(inner.expression, scope);
  }
  if (ts.isElementAccessExpression(inner)) {
    const arg = unwrapExpression(inner.argumentExpression);
    if (ts.isStringLiteralLike(arg) && arg.text === "createRequire") {
      return isModuleNamespaceExpr(inner.expression, scope);
    }
  }
  return false;
}

function isCreateRequireCall(expr: ts.Expression, scope: ScopeMap): boolean {
  const inner = unwrapExpression(expr);
  return ts.isCallExpression(inner) && isCreateRequireFnExpr(inner.expression, scope);
}

function isRequireFnExpr(expr: ts.Expression, scope: ScopeMap): boolean {
  const inner = unwrapExpression(expr);
  if (isCreateRequireCall(inner, scope)) return true;
  if (ts.isIdentifier(inner)) {
    const bound = scope.get(inner.text);
    if (bound === "require-fn") return true;
    if (bound !== undefined) return false;
    return inner.text === "require";
  }
  return false;
}

function isHttpSpecifier(expr: ts.Expression | undefined, scope: ScopeMap): boolean {
  if (!expr) return false;
  const inner = unwrapExpression(expr);
  return ts.isStringLiteralLike(inner)
    ? HTTP_MODULES.has(inner.text)
    : ts.isIdentifier(inner) && scope.get(inner.text) === "http-specifier";
}

function isHttpModuleLoadCall(expr: ts.Expression, scope: ScopeMap): boolean {
  const inner = unwrapExpression(expr);
  if (ts.isAwaitExpression(inner)) return isHttpModuleLoadCall(inner.expression, scope);
  if (!ts.isCallExpression(inner)) return false;
  const isDynamic = inner.expression.kind === ts.SyntaxKind.ImportKeyword;
  const isRequire = isRequireFnExpr(inner.expression, scope);
  return (isDynamic || isRequire) && isHttpSpecifier(inner.arguments[0], scope);
}

function isGlobalObjectExpr(expr: ts.Expression, scope: ScopeMap): boolean {
  const inner = unwrapExpression(expr);
  if (!ts.isIdentifier(inner)) return false;
  const bound = scope.get(inner.text);
  if (bound === "global-object") return true;
  if (bound !== undefined) return false;
  return GLOBAL_RECEIVERS.has(inner.text);
}

function isGlobalFetchAccess(node: ts.Node, scope: ScopeMap): boolean {
  if (isInTypeContext(node)) return false;
  if (ts.isPropertyAccessExpression(node) && node.name.text === "fetch") {
    return isGlobalObjectExpr(node.expression, scope);
  }
  if (ts.isElementAccessExpression(node)) {
    const arg = unwrapExpression(node.argumentExpression);
    if (ts.isStringLiteralLike(arg) && arg.text === "fetch") {
      return isGlobalObjectExpr(node.expression, scope);
    }
  }
  return false;
}

function isGlobalFetchExpr(expr: ts.Expression, scope: ScopeMap): boolean {
  const inner = unwrapExpression(expr);
  if (ts.isBinaryExpression(inner)) {
    if (
      inner.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken ||
      inner.operatorToken.kind === ts.SyntaxKind.BarBarToken
    ) {
      return isGlobalFetchExpr(inner.left, scope) || isGlobalFetchExpr(inner.right, scope);
    }
    if (inner.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken) {
      return isGlobalFetchExpr(inner.right, scope);
    }
  }
  if (ts.isConditionalExpression(inner)) {
    return isGlobalFetchExpr(inner.whenTrue, scope) || isGlobalFetchExpr(inner.whenFalse, scope);
  }
  if (ts.isIdentifier(inner)) {
    const bound = scope.get(inner.text);
    if (bound === "global-fetch") return true;
    if (bound !== undefined) return false;
    return inner.text === "fetch";
  }
  return isGlobalFetchAccess(inner, scope);
}

function isHttpModuleExpr(expr: ts.Expression, scope: ScopeMap): boolean {
  const inner = unwrapExpression(expr);
  if (ts.isBinaryExpression(inner)) {
    if (
      inner.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken ||
      inner.operatorToken.kind === ts.SyntaxKind.BarBarToken
    ) {
      return isHttpModuleExpr(inner.left, scope) || isHttpModuleExpr(inner.right, scope);
    }
    if (inner.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken) {
      return isHttpModuleExpr(inner.right, scope);
    }
  }
  if (ts.isConditionalExpression(inner)) {
    return isHttpModuleExpr(inner.whenTrue, scope) || isHttpModuleExpr(inner.whenFalse, scope);
  }
  if (isHttpModuleLoadCall(inner, scope)) return true;
  if (ts.isIdentifier(inner)) return scope.get(inner.text) === "http-module";
  if (ts.isPropertyAccessExpression(inner) || ts.isElementAccessExpression(inner)) {
    return isHttpModuleExpr(inner.expression, scope);
  }
  return false;
}

function classifyInitializer(init: ts.Expression, scope: ScopeMap): BindingKind {
  if (isGlobalFetchExpr(init, scope)) return "global-fetch";
  if (isGlobalObjectExpr(init, scope)) return "global-object";
  if (isHttpModuleExpr(init, scope)) return "http-module";
  if (isModuleNamespaceExpr(init, scope)) return "module-namespace";
  if (isCreateRequireFnExpr(init, scope)) return "create-require-fn";
  if (isCreateRequireCall(init, scope) || isRequireFnExpr(init, scope)) return "require-fn";
  return "shadowed";
}

function bindPatternWithDefaults(
  name: ts.BindingName,
  scope: Map<string, BindingKind>,
  evalScope: ScopeMap,
): void {
  if (ts.isIdentifier(name)) {
    scope.set(name.text, "shadowed");
    return;
  }
  for (const el of name.elements) {
    if (!ts.isBindingElement(el)) continue;
    if (ts.isIdentifier(el.name) && el.initializer !== undefined) {
      scope.set(el.name.text, classifyInitializer(el.initializer, evalScope));
    } else {
      bindPatternWithDefaults(el.name, scope, evalScope);
    }
  }
}

function recordVariableDeclaration(
  decl: ts.VariableDeclaration,
  scope: Map<string, BindingKind>,
): void {
  const init = decl.initializer;
  if (ts.isIdentifier(decl.name)) {
    if (
      ts.isVariableDeclarationList(decl.parent) &&
      (decl.parent.flags & ts.NodeFlags.Const) !== 0 &&
      isHttpSpecifier(init, scope)
    ) {
      scope.set(decl.name.text, "http-specifier");
      return;
    }
    scope.set(decl.name.text, init !== undefined ? classifyInitializer(init, scope) : "shadowed");
    return;
  }

  if (ts.isObjectBindingPattern(decl.name) && init !== undefined) {
    if (isGlobalObjectExpr(init, scope)) {
      for (const el of decl.name.elements) {
        if (bindingElementPropertyKey(el) === "fetch" && ts.isIdentifier(el.name)) {
          scope.set(el.name.text, "global-fetch");
        } else if (ts.isIdentifier(el.name) && el.initializer !== undefined) {
          scope.set(el.name.text, classifyInitializer(el.initializer, scope));
        } else {
          bindPatternNames(el.name, "shadowed", scope);
        }
      }
      return;
    }
    if (isHttpModuleExpr(init, scope)) {
      bindPatternNames(decl.name, "http-module", scope);
      return;
    }
    if (isModuleNamespaceExpr(init, scope)) {
      for (const el of decl.name.elements) {
        if (bindingElementPropertyKey(el) === "createRequire" && ts.isIdentifier(el.name)) {
          scope.set(el.name.text, "create-require-fn");
        } else {
          bindPatternNames(el.name, "shadowed", scope);
        }
      }
      return;
    }
  }

  bindPatternWithDefaults(decl.name, scope, scope);
}

function extendScope(node: ts.Node, parentScope: ScopeMap): ScopeMap {
  if (!isShadowingNode(node)) return parentScope;
  const scope = new Map(parentScope);

  if (ts.isFunctionLike(node)) {
    if (
      (ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node)) &&
      node.name !== undefined
    ) {
      scope.set(node.name.text, "shadowed");
    }
    for (const param of node.parameters) {
      if (ts.isIdentifier(param.name) && param.initializer !== undefined) {
        scope.set(param.name.text, classifyInitializer(param.initializer, scope));
      } else {
        bindPatternWithDefaults(param.name, scope, scope);
      }
    }
  }
  if (ts.isCatchClause(node) && node.variableDeclaration) {
    bindPatternNames(node.variableDeclaration.name, "shadowed", scope);
  }
  if (
    (ts.isForStatement(node) || ts.isForInStatement(node) || ts.isForOfStatement(node)) &&
    node.initializer &&
    ts.isVariableDeclarationList(node.initializer)
  ) {
    for (const decl of node.initializer.declarations) recordVariableDeclaration(decl, scope);
  }

  if (
    ts.isSourceFile(node) ||
    ts.isBlock(node) ||
    ts.isCaseClause(node) ||
    ts.isDefaultClause(node) ||
    ts.isModuleBlock(node)
  ) {
    for (const stmt of node.statements) {
      if (ts.isVariableStatement(stmt)) {
        for (const decl of stmt.declarationList.declarations)
          recordVariableDeclaration(decl, scope);
      } else if (ts.isFunctionDeclaration(stmt) && stmt.name) {
        scope.set(stmt.name.text, "shadowed");
      } else if (ts.isClassDeclaration(stmt) && stmt.name) {
        scope.set(stmt.name.text, "shadowed");
      } else if (
        ts.isImportDeclaration(stmt) &&
        stmt.importClause &&
        !stmt.importClause.isTypeOnly
      ) {
        const specText = ts.isStringLiteralLike(stmt.moduleSpecifier)
          ? stmt.moduleSpecifier.text
          : "";
        const fromHttp = HTTP_MODULES.has(specText);
        const fromModule = MODULE_BUILTINS.has(specText);
        if (fromModule) {
          if (stmt.importClause.name) scope.set(stmt.importClause.name.text, "module-namespace");
          const bindings = stmt.importClause.namedBindings;
          if (bindings && ts.isNamespaceImport(bindings)) {
            scope.set(bindings.name.text, "module-namespace");
          } else if (bindings && ts.isNamedImports(bindings)) {
            for (const spec of bindings.elements) {
              if (spec.isTypeOnly) continue;
              const imported = spec.propertyName?.text ?? spec.name.text;
              scope.set(
                spec.name.text,
                imported === "createRequire" ? "create-require-fn" : "shadowed",
              );
            }
          }
          continue;
        }
        const kind: BindingKind = fromHttp ? "http-module" : "shadowed";
        if (stmt.importClause.name) scope.set(stmt.importClause.name.text, kind);
        const bindings = stmt.importClause.namedBindings;
        if (bindings && ts.isNamespaceImport(bindings)) {
          scope.set(bindings.name.text, kind);
        } else if (bindings && ts.isNamedImports(bindings)) {
          for (const spec of bindings.elements) {
            if (!spec.isTypeOnly) scope.set(spec.name.text, kind);
          }
        }
      } else if (ts.isImportEqualsDeclaration(stmt) && !stmt.isTypeOnly) {
        const specText =
          ts.isExternalModuleReference(stmt.moduleReference) &&
          ts.isStringLiteralLike(stmt.moduleReference.expression)
            ? stmt.moduleReference.expression.text
            : "";
        const kind: BindingKind = HTTP_MODULES.has(specText)
          ? "http-module"
          : MODULE_BUILTINS.has(specText)
            ? "module-namespace"
            : "shadowed";
        scope.set(stmt.name.text, kind);
      }
    }
  }

  return scope;
}

function isValueIdentifierReference(id: ts.Identifier): boolean {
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
    (ts.isFunctionExpression(parent) && parent.name === id) ||
    (ts.isClassDeclaration(parent) && parent.name === id) ||
    (ts.isBindingElement(parent) && (parent.name === id || parent.propertyName === id)) ||
    ts.isImportSpecifier(parent) ||
    ts.isImportClause(parent) ||
    ts.isNamespaceImport(parent) ||
    ts.isImportEqualsDeclaration(parent) ||
    ts.isExportSpecifier(parent) ||
    ts.isTypeReferenceNode(parent) ||
    ts.isTypeQueryNode(parent)
  ) {
    return false;
  }
  return !isInTypeContext(id);
}

function isGlobalFetchIdentifierReference(id: ts.Identifier, scope: ScopeMap): boolean {
  if (!isValueIdentifierReference(id)) return false;
  const bound = scope.get(id.text);
  if (bound === "global-fetch") return true;
  if (bound !== undefined) return false;
  return id.text === "fetch";
}

function isDestructuredGlobalFetch(node: ts.Node, scope: ScopeMap): boolean {
  if (!ts.isBindingElement(node)) return false;
  if (bindingElementPropertyKey(node) !== "fetch") return false;
  const pattern = node.parent;
  if (!ts.isObjectBindingPattern(pattern)) return false;
  const decl = pattern.parent;
  if (!ts.isVariableDeclaration(decl) || decl.initializer === undefined) return false;
  return isGlobalObjectExpr(decl.initializer, scope);
}

function importsHttpModule(node: ts.Node, scope: ScopeMap): boolean {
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
    const isRequire = isRequireFnExpr(node.expression, scope);
    return (isDynamic || isRequire) && isHttpSpecifier(node.arguments[0], scope);
  }
  return false;
}

function isZeroLiteral(expr: ts.Expression): boolean {
  const inner = unwrapExpression(expr);
  if (ts.isNumericLiteral(inner)) return Number(inner.text) === 0;
  if (
    ts.isPrefixUnaryExpression(inner) &&
    (inner.operator === ts.SyntaxKind.PlusToken || inner.operator === ts.SyntaxKind.MinusToken)
  ) {
    const operand = unwrapExpression(inner.operand);
    return ts.isNumericLiteral(operand) && Number(operand.text) === 0;
  }
  return false;
}

function endsWithZeroFallback(expr: ts.Expression): boolean {
  const inner = unwrapExpression(expr);
  if (isZeroLiteral(inner)) return true;
  if (
    ts.isBinaryExpression(inner) &&
    (inner.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken ||
      inner.operatorToken.kind === ts.SyntaxKind.BarBarToken)
  ) {
    return endsWithZeroFallback(inner.right);
  }
  return false;
}

function isNumericConversionCall(node: ts.CallExpression): boolean {
  const callee = unwrapExpression(node.expression);
  if (ts.isIdentifier(callee) && NUMERIC_CONVERTERS.has(callee.text)) {
    return true;
  }
  if (ts.isPropertyAccessExpression(callee)) {
    const target = unwrapExpression(callee.expression);
    return (
      ts.isIdentifier(target) &&
      target.text === "Number" &&
      (callee.name.text === "parseFloat" || callee.name.text === "parseInt")
    );
  }
  return false;
}

function lastName(expr: ts.Expression): string | undefined {
  const inner = unwrapExpression(expr);
  if (ts.isIdentifier(inner)) return inner.text;
  if (ts.isPropertyAccessExpression(inner)) return inner.name.text;
  if (ts.isElementAccessExpression(inner)) {
    const arg = unwrapExpression(inner.argumentExpression);
    if (ts.isStringLiteralLike(arg)) return arg.text;
  }
  return undefined;
}

function operandReferencesCoordinate(expr: ts.Expression): boolean {
  const inner = unwrapExpression(expr);
  if (
    ts.isBinaryExpression(inner) &&
    (inner.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken ||
      inner.operatorToken.kind === ts.SyntaxKind.BarBarToken)
  ) {
    return operandReferencesCoordinate(inner.left) || operandReferencesCoordinate(inner.right);
  }
  if (ts.isPrefixUnaryExpression(inner) && inner.operator === ts.SyntaxKind.PlusToken) {
    return operandReferencesCoordinate(inner.operand);
  }
  if (ts.isCallExpression(inner) && isNumericConversionCall(inner)) {
    const firstArg = inner.arguments[0];
    return firstArg !== undefined && operandReferencesCoordinate(firstArg);
  }
  const name = lastName(inner);
  return name !== undefined && COORDINATE_NAME.test(name);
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

  const visit = (node: ts.Node, scope: ScopeMap): void => {
    const nextScope = extendScope(node, scope);

    if (ts.isIdentifier(node) && isGlobalFetchIdentifierReference(node, nextScope)) {
      record("raw-fetch", node.parent);
    }
    if (
      importsHttpModule(node, nextScope) ||
      isGlobalFetchAccess(node, nextScope) ||
      isDestructuredGlobalFetch(node, nextScope)
    ) {
      record("raw-fetch", node);
    }
    if (ts.isCallExpression(node) && !importsHttpModule(node, nextScope)) {
      if (isHttpModuleExpr(node.expression, nextScope)) {
        record("raw-fetch", node);
      }
    }
    if (
      ts.isBinaryExpression(node) &&
      (node.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken ||
        node.operatorToken.kind === ts.SyntaxKind.BarBarToken) &&
      (isZeroLiteral(node.right) ||
        (endsWithZeroFallback(node.right) && !operandReferencesCoordinate(node.right))) &&
      operandReferencesCoordinate(node.left)
    ) {
      record("null-island", node);
    }
    ts.forEachChild(node, (child) => visit(child, nextScope));
  };

  visit(parsed, new Map());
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
