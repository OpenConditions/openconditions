import ts from "typescript";

export function scriptKindForFile(file: string): ts.ScriptKind {
  if (file.endsWith(".tsx")) return ts.ScriptKind.TSX;
  if (file.endsWith(".jsx")) return ts.ScriptKind.JSX;
  if (file.endsWith(".js") || file.endsWith(".mjs") || file.endsWith(".cjs")) {
    return ts.ScriptKind.JS;
  }
  return ts.ScriptKind.TS;
}

export function bindingElementPropertyKey(el: ts.BindingElement): string | undefined {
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

export function unwrapExpression(expr: ts.Expression): ts.Expression {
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

export function resolveStringExpression(
  node: ts.Node | undefined,
  constStrings: ReadonlyMap<string, string>,
): string | undefined {
  if (node === undefined || !ts.isExpression(node)) return undefined;
  const inner = unwrapExpression(node);
  if (ts.isStringLiteralLike(inner)) return inner.text;
  if (ts.isIdentifier(inner)) return constStrings.get(inner.text);
  return undefined;
}

export function isLexicalScopeNode(node: ts.Node): boolean {
  return (
    ts.isSourceFile(node) ||
    ts.isBlock(node) ||
    ts.isFunctionLike(node) ||
    ts.isCaseClause(node) ||
    ts.isDefaultClause(node) ||
    ts.isModuleBlock(node) ||
    ts.isForStatement(node) ||
    ts.isForInStatement(node) ||
    ts.isForOfStatement(node) ||
    ts.isCatchClause(node)
  );
}
