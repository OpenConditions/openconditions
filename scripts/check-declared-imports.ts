/**
 * Declared-imports policy gate.
 *
 * Verifies via the TypeScript AST that every workspace package under
 * `packages/*` and `services/*` imports only Node builtins, relative files,
 * itself, or packages declared in its own `package.json` (`dependencies`,
 * `peerDependencies`, `optionalDependencies` for production `src/`; plus
 * `devDependencies` for tests). Prevents phantom workspace/transitive imports
 * before tarball packing or container builds.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { isBuiltin } from "node:module";
import { join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const MODULE_BUILTINS = new Set(["node:module", "module"]);
const SKIP_DIRS = new Set([
  "node_modules",
  "dist",
  "build",
  "coverage",
  ".turbo",
  "drizzle",
  "fixtures",
  "golden",
  "snapshots",
]);

export interface UndeclaredImportViolation {
  packageName: string;
  file: string;
  line: number;
  specifier: string;
  packageSpec: string;
  scope: "runtime" | "test";
}

export function packageNameOf(specifier: string): string | null {
  if (specifier.startsWith(".") || specifier.startsWith("/") || specifier.startsWith("#")) {
    return null;
  }
  if (isBuiltin(specifier)) return null;
  if (specifier.startsWith("@")) {
    const parts = specifier.split("/");
    return parts.length >= 2 ? `${parts[0]}/${parts[1]}` : specifier;
  }
  return specifier.split("/")[0] ?? specifier;
}

function scriptKindForFile(filePath: string): ts.ScriptKind {
  if (filePath.endsWith(".tsx")) return ts.ScriptKind.TSX;
  if (filePath.endsWith(".jsx")) return ts.ScriptKind.JSX;
  if (filePath.endsWith(".js") || filePath.endsWith(".mjs") || filePath.endsWith(".cjs")) {
    return ts.ScriptKind.JS;
  }
  return ts.ScriptKind.TS;
}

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

function bindingElementKey(el: ts.BindingElement): string | undefined {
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

type DeclBindingKind = "shadowed" | "module-namespace" | "create-require-fn" | "require-fn";

interface DeclScope {
  bindings: ReadonlyMap<string, DeclBindingKind>;
  constStrings: ReadonlyMap<string, string>;
}

function isLexicalScopeNode(node: ts.Node): boolean {
  return (
    ts.isSourceFile(node) ||
    ts.isBlock(node) ||
    ts.isFunctionLike(node) ||
    ts.isForStatement(node) ||
    ts.isForInStatement(node) ||
    ts.isForOfStatement(node) ||
    ts.isCatchClause(node) ||
    ts.isCaseClause(node) ||
    ts.isDefaultClause(node) ||
    ts.isModuleBlock(node)
  );
}

function shadowBindingNames(
  name: ts.BindingName,
  bindings: Map<string, DeclBindingKind>,
  constStrings: Map<string, string>,
): void {
  if (ts.isIdentifier(name)) {
    bindings.set(name.text, "shadowed");
    constStrings.delete(name.text);
  } else {
    for (const el of name.elements) {
      if (ts.isBindingElement(el)) shadowBindingNames(el.name, bindings, constStrings);
    }
  }
}

function resolveConstString(
  node: ts.Node | undefined,
  constStrings: ReadonlyMap<string, string>,
): string | undefined {
  if (node === undefined || !ts.isExpression(node)) return undefined;
  const inner = unwrapExpression(node);
  if (ts.isStringLiteralLike(inner)) return inner.text;
  if (ts.isIdentifier(inner)) return constStrings.get(inner.text);
  return undefined;
}

function isModuleBuiltinLoad(expr: ts.Expression, scope: DeclScope): boolean {
  const inner = unwrapExpression(expr);
  if (ts.isAwaitExpression(inner)) return isModuleBuiltinLoad(inner.expression, scope);
  if (!ts.isCallExpression(inner)) return false;
  const callee = unwrapExpression(inner.expression);
  const isDynamic = inner.expression.kind === ts.SyntaxKind.ImportKeyword;
  const isRequire =
    ts.isIdentifier(callee) &&
    (callee.text === "require"
      ? scope.bindings.get("require") !== "shadowed"
      : scope.bindings.get(callee.text) === "require-fn");
  const spec = resolveConstString(inner.arguments[0], scope.constStrings);
  return (isDynamic || isRequire) && spec !== undefined && MODULE_BUILTINS.has(spec);
}

function isModuleNamespaceExpr(expr: ts.Expression, scope: DeclScope): boolean {
  const inner = unwrapExpression(expr);
  if (isModuleBuiltinLoad(inner, scope)) return true;
  return ts.isIdentifier(inner) && scope.bindings.get(inner.text) === "module-namespace";
}

function isCreateRequireFnExpr(expr: ts.Expression, scope: DeclScope): boolean {
  const inner = unwrapExpression(expr);
  if (ts.isIdentifier(inner) && scope.bindings.get(inner.text) === "create-require-fn") return true;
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

function isCreateRequireCall(expr: ts.Expression, scope: DeclScope): boolean {
  const inner = unwrapExpression(expr);
  return ts.isCallExpression(inner) && isCreateRequireFnExpr(inner.expression, scope);
}

function isRequireFnExpr(expr: ts.Expression, scope: DeclScope): boolean {
  const inner = unwrapExpression(expr);
  if (isCreateRequireCall(inner, scope)) return true;
  if (ts.isIdentifier(inner)) {
    const bound = scope.bindings.get(inner.text);
    if (bound === "require-fn") return true;
    if (bound !== undefined) return false;
    return inner.text === "require";
  }
  return false;
}

function recordVarDecl(
  decl: ts.VariableDeclaration,
  isConst: boolean,
  bindings: Map<string, DeclBindingKind>,
  constStrings: Map<string, string>,
): void {
  const scope: DeclScope = { bindings, constStrings };
  const init = decl.initializer;
  if (ts.isIdentifier(decl.name)) {
    constStrings.delete(decl.name.text);
    if (init !== undefined) {
      if (isModuleNamespaceExpr(init, scope)) {
        bindings.set(decl.name.text, "module-namespace");
        return;
      }
      if (isCreateRequireFnExpr(init, scope)) {
        bindings.set(decl.name.text, "create-require-fn");
        return;
      }
      if (isCreateRequireCall(init, scope) || isRequireFnExpr(init, scope)) {
        bindings.set(decl.name.text, "require-fn");
        return;
      }
      if (isConst) {
        const str = resolveConstString(init, constStrings);
        if (str !== undefined) {
          bindings.set(decl.name.text, "shadowed");
          constStrings.set(decl.name.text, str);
          return;
        }
      }
    }
    bindings.set(decl.name.text, "shadowed");
    return;
  }
  if (
    ts.isObjectBindingPattern(decl.name) &&
    init !== undefined &&
    isModuleNamespaceExpr(init, scope)
  ) {
    for (const el of decl.name.elements) {
      if (bindingElementKey(el) === "createRequire" && ts.isIdentifier(el.name)) {
        bindings.set(el.name.text, "create-require-fn");
        constStrings.delete(el.name.text);
      } else {
        shadowBindingNames(el.name, bindings, constStrings);
      }
    }
    return;
  }
  shadowBindingNames(decl.name, bindings, constStrings);
}

function extendDeclScope(node: ts.Node, parent: DeclScope): DeclScope {
  if (!isLexicalScopeNode(node)) return parent;
  const bindings = new Map(parent.bindings);
  const constStrings = new Map(parent.constStrings);

  if (ts.isFunctionLike(node)) {
    if (
      (ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node)) &&
      node.name !== undefined
    ) {
      bindings.set(node.name.text, "shadowed");
      constStrings.delete(node.name.text);
    }
    for (const param of node.parameters) shadowBindingNames(param.name, bindings, constStrings);
  }
  if (ts.isCatchClause(node) && node.variableDeclaration) {
    shadowBindingNames(node.variableDeclaration.name, bindings, constStrings);
  }
  if (
    (ts.isForStatement(node) || ts.isForInStatement(node) || ts.isForOfStatement(node)) &&
    node.initializer &&
    ts.isVariableDeclarationList(node.initializer)
  ) {
    const isConst = (node.initializer.flags & ts.NodeFlags.Const) !== 0;
    for (const decl of node.initializer.declarations) {
      recordVarDecl(decl, isConst, bindings, constStrings);
    }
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
      if (ts.isImportDeclaration(stmt) && stmt.importClause && !stmt.importClause.isTypeOnly) {
        const isModule =
          ts.isStringLiteralLike(stmt.moduleSpecifier) &&
          MODULE_BUILTINS.has(stmt.moduleSpecifier.text);
        if (stmt.importClause.name) {
          bindings.set(stmt.importClause.name.text, isModule ? "module-namespace" : "shadowed");
          constStrings.delete(stmt.importClause.name.text);
        }
        const named = stmt.importClause.namedBindings;
        if (named && ts.isNamespaceImport(named)) {
          bindings.set(named.name.text, isModule ? "module-namespace" : "shadowed");
          constStrings.delete(named.name.text);
        } else if (named && ts.isNamedImports(named)) {
          for (const spec of named.elements) {
            if (spec.isTypeOnly) continue;
            const imported = spec.propertyName?.text ?? spec.name.text;
            bindings.set(
              spec.name.text,
              isModule && imported === "createRequire" ? "create-require-fn" : "shadowed",
            );
            constStrings.delete(spec.name.text);
          }
        }
      }
    }
    for (const stmt of node.statements) {
      if (ts.isImportEqualsDeclaration(stmt) && !stmt.isTypeOnly) {
        const isModule =
          ts.isExternalModuleReference(stmt.moduleReference) &&
          ts.isStringLiteralLike(stmt.moduleReference.expression) &&
          MODULE_BUILTINS.has(stmt.moduleReference.expression.text);
        bindings.set(stmt.name.text, isModule ? "module-namespace" : "shadowed");
        constStrings.delete(stmt.name.text);
      } else if (ts.isVariableStatement(stmt)) {
        const isConst = (stmt.declarationList.flags & ts.NodeFlags.Const) !== 0;
        for (const decl of stmt.declarationList.declarations) {
          recordVarDecl(decl, isConst, bindings, constStrings);
        }
      } else if ((ts.isFunctionDeclaration(stmt) || ts.isClassDeclaration(stmt)) && stmt.name) {
        bindings.set(stmt.name.text, "shadowed");
        constStrings.delete(stmt.name.text);
      }
    }
  }
  return { bindings, constStrings };
}

function collectSpecifiers(
  source: string,
  filePath: string,
): Array<{ specifier: string; line: number; typeOnly: boolean }> {
  const parsed = ts.createSourceFile(
    filePath,
    source,
    ts.ScriptTarget.ESNext,
    true,
    scriptKindForFile(filePath),
  );
  const found: Array<{ specifier: string; line: number; typeOnly: boolean }> = [];
  const record = (specifier: string | undefined, at: ts.Node, typeOnly: boolean): void => {
    if (specifier !== undefined) {
      const { line } = parsed.getLineAndCharacterOfPosition(at.getStart(parsed));
      found.push({ specifier, line: line + 1, typeOnly });
    }
  };
  const visit = (node: ts.Node, scope: DeclScope): void => {
    const nextScope = extendDeclScope(node, scope);
    if (ts.isImportDeclaration(node)) {
      const clause = node.importClause;
      const typeOnly =
        Boolean(clause?.isTypeOnly) ||
        (!clause?.name &&
          clause?.namedBindings !== undefined &&
          ts.isNamedImports(clause.namedBindings) &&
          clause.namedBindings.elements.length > 0 &&
          clause.namedBindings.elements.every((el) => el.isTypeOnly));
      if (ts.isStringLiteralLike(node.moduleSpecifier)) {
        record(node.moduleSpecifier.text, node, typeOnly);
      }
    } else if (ts.isExportDeclaration(node)) {
      const typeOnly =
        node.isTypeOnly ||
        (node.exportClause !== undefined &&
          ts.isNamedExports(node.exportClause) &&
          node.exportClause.elements.length > 0 &&
          node.exportClause.elements.every((el) => el.isTypeOnly));
      if (node.moduleSpecifier && ts.isStringLiteralLike(node.moduleSpecifier)) {
        record(node.moduleSpecifier.text, node, typeOnly);
      }
    } else if (ts.isImportEqualsDeclaration(node)) {
      if (
        ts.isExternalModuleReference(node.moduleReference) &&
        ts.isStringLiteralLike(node.moduleReference.expression)
      ) {
        record(node.moduleReference.expression.text, node, node.isTypeOnly);
      }
    } else if (ts.isImportTypeNode(node)) {
      if (ts.isLiteralTypeNode(node.argument) && ts.isStringLiteralLike(node.argument.literal)) {
        record(node.argument.literal.text, node, true);
      }
    } else if (ts.isCallExpression(node)) {
      const isDynamic = node.expression.kind === ts.SyntaxKind.ImportKeyword;
      const isRequire = isRequireFnExpr(node.expression, nextScope);
      if (isDynamic || isRequire) {
        record(resolveConstString(node.arguments[0], nextScope.constStrings), node, false);
      }
    }
    ts.forEachChild(node, (child) => visit(child, nextScope));
  };
  visit(parsed, { bindings: new Map(), constStrings: new Map() });
  return found;
}

interface PackageManifest {
  name: string;
  dependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
}

const isTestPath = (relPath: string): boolean =>
  relPath.includes("/__tests__/") ||
  relPath.endsWith(".test.ts") ||
  relPath.endsWith(".test.tsx") ||
  relPath.endsWith(".integration.ts");

function typesPackageNameOf(pkg: string): string {
  if (pkg.startsWith("@")) {
    const [scope, name] = pkg.slice(1).split("/");
    return `@types/${scope}__${name}`;
  }
  return `@types/${pkg}`;
}

export function checkPackageDeclaredImports(
  pkgDir: string,
  root: string = ROOT,
  rootDevDeps: ReadonlySet<string> = new Set(),
): UndeclaredImportViolation[] {
  const manifestPath = join(pkgDir, "package.json");
  if (!existsSync(manifestPath)) return [];
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as PackageManifest;
  const runtimeAllowed = new Set<string>([
    manifest.name,
    ...Object.keys(manifest.dependencies ?? {}),
    ...Object.keys(manifest.peerDependencies ?? {}),
    ...Object.keys(manifest.optionalDependencies ?? {}),
  ]);
  const devDeps = new Set<string>(Object.keys(manifest.devDependencies ?? {}));
  const testAllowed = new Set<string>([...runtimeAllowed, ...devDeps, ...rootDevDeps]);
  const srcDir = join(pkgDir, "src");
  if (!existsSync(srcDir)) return [];

  const violations: UndeclaredImportViolation[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) walk(join(dir, entry.name));
        continue;
      }
      if (!/\.(?:ts|tsx|mts|cts|js|mjs|cjs)$/.test(entry.name) || entry.name.endsWith(".d.ts")) {
        continue;
      }
      const abs = join(dir, entry.name);
      const rel = relative(root, abs).split(sep).join("/");
      const testFile = isTestPath(rel);
      const allowed = testFile ? testAllowed : runtimeAllowed;
      const source = readFileSync(abs, "utf8");
      for (const { specifier, line, typeOnly } of collectSpecifiers(source, rel)) {
        const pkg = packageNameOf(specifier);
        if (pkg === null) continue;
        const typesPkg = typeOnly ? typesPackageNameOf(pkg) : null;
        if (
          allowed.has(pkg) ||
          (typesPkg !== null &&
            (allowed.has(typesPkg) || devDeps.has(typesPkg) || rootDevDeps.has(typesPkg))) ||
          (typeOnly && (devDeps.has(pkg) || rootDevDeps.has(pkg)))
        ) {
          continue;
        }
        violations.push({
          packageName: manifest.name,
          file: rel,
          line,
          specifier,
          packageSpec: pkg,
          scope: testFile ? "test" : "runtime",
        });
      }
    }
  };
  walk(srcDir);
  return violations;
}

export function checkDeclaredImports(root: string = ROOT): {
  packages: number;
  violations: UndeclaredImportViolation[];
} {
  const rootManifest = JSON.parse(
    readFileSync(join(root, "package.json"), "utf8"),
  ) as PackageManifest;
  const rootDevDeps = new Set<string>([
    ...Object.keys(rootManifest.dependencies ?? {}),
    ...Object.keys(rootManifest.devDependencies ?? {}),
  ]);
  const violations: UndeclaredImportViolation[] = [];
  let packages = 0;
  for (const group of ["packages", "services"]) {
    const groupDir = join(root, group);
    if (!existsSync(groupDir)) continue;
    for (const entry of readdirSync(groupDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const pkgDir = join(groupDir, entry.name);
      if (!existsSync(join(pkgDir, "package.json"))) continue;
      packages += 1;
      violations.push(...checkPackageDeclaredImports(pkgDir, root, rootDevDeps));
    }
  }
  return { packages, violations };
}

function main(): void {
  const { packages, violations } = checkDeclaredImports();
  if (violations.length > 0) {
    console.error(`Declared-imports check failed (${violations.length} violation(s)):`);
    for (const v of violations) {
      console.error(
        `  ${v.file}:${v.line} imports "${v.specifier}" (${v.packageSpec}) not declared in ${v.packageName} (${v.scope})`,
      );
    }
    console.error(
      "Fix: Declare each runtime dependency in the package's `package.json` (`dependencies` or `peerDependencies`), or remove the stray import.",
    );
    process.exitCode = 1;
    return;
  }
  console.log(`✓ declared-imports check passed: ${packages} workspace packages`);
}

const entrypoint = process.argv[1] ? resolve(process.argv[1]) : undefined;
if (entrypoint === fileURLToPath(import.meta.url)) main();
