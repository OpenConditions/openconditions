import ts from "typescript";
import {
  bindingElementPropertyKey,
  isLexicalScopeNode,
  resolveStringExpression,
  unwrapExpression,
} from "./typescript-ast.ts";

const MODULE_BUILTINS = new Set(["module", "node:module"]);

type LoaderBindingKind = "shadowed" | "module-namespace" | "create-require-fn" | "require-fn";

export interface LoaderScope {
  policy: "reachability" | "declared-imports";
  constStrings: Map<string, string>;
  loaders: Map<string, LoaderBindingKind>;
}

// Reachability includes nested loaders and awaited aliases. The dependency
// gate accepts await around a module load, but requires a direct loader name.
function isModuleNamespaceExpr(expr: ts.Expression, scope: LoaderScope): boolean {
  const outer = unwrapExpression(expr);
  let inner = outer;
  while (ts.isAwaitExpression(inner)) inner = unwrapExpression(inner.expression);
  if (ts.isIdentifier(inner)) {
    return (
      (inner === outer || scope.policy === "reachability") &&
      scope.loaders.get(inner.text) === "module-namespace"
    );
  }
  if (!ts.isCallExpression(inner)) return false;
  const spec = resolveStringExpression(inner.arguments[0], scope.constStrings);
  if (spec === undefined || !MODULE_BUILTINS.has(spec)) return false;
  if (inner.expression.kind === ts.SyntaxKind.ImportKeyword) return true;
  if (scope.policy === "reachability") return isRequireFnExpr(inner.expression, scope);
  const callee = unwrapExpression(inner.expression);
  return (
    ts.isIdentifier(callee) &&
    (callee.text === "require"
      ? scope.loaders.get("require") !== "shadowed"
      : scope.loaders.get(callee.text) === "require-fn")
  );
}

function isCreateRequireFnExpr(expr: ts.Expression, scope: LoaderScope): boolean {
  const inner = unwrapExpression(expr);
  if (ts.isIdentifier(inner)) {
    const bound = scope.loaders.get(inner.text);
    if (bound === "create-require-fn") return true;
    if (bound !== undefined) return false;
    return scope.policy === "reachability" && inner.text === "createRequire";
  }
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

export function isRequireFnExpr(expr: ts.Expression, scope: LoaderScope): boolean {
  const inner = unwrapExpression(expr);
  if (ts.isCallExpression(inner)) return isCreateRequireFnExpr(inner.expression, scope);
  if (ts.isIdentifier(inner)) {
    const bound = scope.loaders.get(inner.text);
    if (bound === "require-fn") return true;
    if (bound !== undefined) return false;
    return inner.text === "require";
  }
  return false;
}

function bind(scope: LoaderScope, name: ts.Identifier, kind: LoaderBindingKind): void {
  scope.constStrings.delete(name.text);
  scope.loaders.set(name.text, kind);
}

function shadowNames(name: ts.BindingName, scope: LoaderScope): void {
  if (ts.isIdentifier(name)) {
    bind(scope, name, "shadowed");
  } else {
    for (const el of name.elements) {
      if (ts.isBindingElement(el)) shadowNames(el.name, scope);
    }
  }
}

function recordLoaderVarDecl(
  decl: ts.VariableDeclaration,
  isConst: boolean,
  scope: LoaderScope,
): void {
  const { constStrings, loaders } = scope;
  const init = decl.initializer;
  if (ts.isIdentifier(decl.name)) {
    constStrings.delete(decl.name.text);
    if (init !== undefined) {
      if (isModuleNamespaceExpr(init, scope)) {
        loaders.set(decl.name.text, "module-namespace");
        return;
      }
      if (isCreateRequireFnExpr(init, scope)) {
        loaders.set(decl.name.text, "create-require-fn");
        return;
      }
      if (isRequireFnExpr(init, scope)) {
        loaders.set(decl.name.text, "require-fn");
        return;
      }
      if (isConst) {
        const value = resolveStringExpression(init, constStrings);
        if (value !== undefined) {
          constStrings.set(decl.name.text, value);
          loaders.set(decl.name.text, "shadowed");
          return;
        }
      }
    }
    loaders.set(decl.name.text, "shadowed");
    return;
  }
  if (
    ts.isObjectBindingPattern(decl.name) &&
    init !== undefined &&
    isModuleNamespaceExpr(init, scope)
  ) {
    for (const el of decl.name.elements) {
      if (bindingElementPropertyKey(el) === "createRequire" && ts.isIdentifier(el.name)) {
        bind(scope, el.name, "create-require-fn");
      } else {
        shadowNames(el.name, scope);
      }
    }
    return;
  }
  shadowNames(decl.name, scope);
}

function recordVariables(list: ts.VariableDeclarationList, scope: LoaderScope): void {
  const isConst = (list.flags & ts.NodeFlags.Const) !== 0;
  for (const decl of list.declarations) recordLoaderVarDecl(decl, isConst, scope);
}

function recordImport(stmt: ts.ImportDeclaration, scope: LoaderScope): void {
  const clause = stmt.importClause;
  if (!clause || clause.isTypeOnly) return;
  const isModule =
    ts.isStringLiteralLike(stmt.moduleSpecifier) && MODULE_BUILTINS.has(stmt.moduleSpecifier.text);
  const namespace = isModule ? "module-namespace" : "shadowed";
  if (clause.name) bind(scope, clause.name, namespace);
  const named = clause.namedBindings;
  if (named && ts.isNamespaceImport(named)) {
    bind(scope, named.name, namespace);
  } else if (named && ts.isNamedImports(named)) {
    for (const spec of named.elements) {
      if (spec.isTypeOnly) continue;
      const imported = spec.propertyName?.text ?? spec.name.text;
      bind(
        scope,
        spec.name,
        isModule && imported === "createRequire" ? "create-require-fn" : "shadowed",
      );
    }
  }
}

export function extendLoaderScope(node: ts.Node, parent: LoaderScope): LoaderScope {
  if (!isLexicalScopeNode(node)) return parent;
  const scope: LoaderScope = {
    policy: parent.policy,
    constStrings: new Map(parent.constStrings),
    loaders: new Map(parent.loaders),
  };

  if (ts.isFunctionLike(node)) {
    if (
      (ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node)) &&
      node.name !== undefined
    ) {
      bind(scope, node.name, "shadowed");
    }
    for (const param of node.parameters) shadowNames(param.name, scope);
  }
  if (ts.isCatchClause(node) && node.variableDeclaration) {
    shadowNames(node.variableDeclaration.name, scope);
  }
  if (
    (ts.isForStatement(node) || ts.isForInStatement(node) || ts.isForOfStatement(node)) &&
    node.initializer &&
    ts.isVariableDeclarationList(node.initializer)
  ) {
    recordVariables(node.initializer, scope);
  }

  if (
    ts.isSourceFile(node) ||
    ts.isBlock(node) ||
    ts.isCaseClause(node) ||
    ts.isDefaultClause(node) ||
    ts.isModuleBlock(node)
  ) {
    // Runtime ESM imports are available before any initializer, even if written later.
    for (const stmt of node.statements) {
      if (ts.isImportDeclaration(stmt)) recordImport(stmt, scope);
    }
    for (const stmt of node.statements) {
      if (ts.isImportEqualsDeclaration(stmt) && !stmt.isTypeOnly) {
        const isModule =
          ts.isExternalModuleReference(stmt.moduleReference) &&
          ts.isStringLiteralLike(stmt.moduleReference.expression) &&
          MODULE_BUILTINS.has(stmt.moduleReference.expression.text);
        bind(scope, stmt.name, isModule ? "module-namespace" : "shadowed");
      } else if (ts.isVariableStatement(stmt)) {
        recordVariables(stmt.declarationList, scope);
      } else if ((ts.isFunctionDeclaration(stmt) || ts.isClassDeclaration(stmt)) && stmt.name) {
        bind(scope, stmt.name, "shadowed");
      }
    }
  }
  return scope;
}
