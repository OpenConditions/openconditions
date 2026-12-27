/**
 * Dead-file / orphan-module policy gate.
 *
 * Uses the TypeScript compiler AST (zero additional dependencies) to build the
 * static and dynamic import/re-export graph across every workspace under
 * `packages/*`, `services/*`, and `integrations/*`, and reports any non-test
 * `.ts`/`.tsx` file under `src/` that is unreachable from any production entry
 * root. Files imported only by tests are treated as orphans.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const ROOT = fileURLToPath(new URL("../", import.meta.url));

const WORKSPACE_GROUPS = ["packages", "services", "integrations"] as const;
type WorkspaceGroup = (typeof WORKSPACE_GROUPS)[number];

const SKIP_DIRS = new Set([
  "node_modules",
  "dist",
  "build",
  "coverage",
  ".turbo",
  "drizzle",
  "fixtures",
  "__fixtures__",
  "golden",
  "snapshots",
]);

const FALLBACK_ENTRIES = ["src/index.ts", "src/index.tsx", "src/main.ts", "src/main.tsx"] as const;
const SERVICE_CONTRACT_ENTRIES = ["src/openapi.ts"] as const;

const SOURCE_EXTENSIONS = [".ts", ".tsx"] as const;
const SCRIPT_EXTENSIONS = [".ts", ".tsx", ".mts", ".cts", ".js", ".mjs", ".cjs"] as const;

export interface DeadFileFinding {
  workspace: string;
  packageName: string;
  file: string;
}

export interface DeadFilesReport {
  workspaces: number;
  scannedFiles: number;
  entryRoots: number;
  orphans: DeadFileFinding[];
}

interface PackageManifest {
  name?: string;
  main?: unknown;
  module?: unknown;
  bin?: unknown;
  exports?: unknown;
  scripts?: Record<string, unknown>;
}

interface IntegrationManifest {
  backend?: { entry?: unknown };
  frontend?: { entry?: unknown };
}

interface WorkspaceInfo {
  group: WorkspaceGroup;
  dir: string;
  relDir: string;
  name: string;
  manifest: PackageManifest;
  sourceFiles: Set<string>;
}

function toPosix(filePath: string): string {
  return filePath.split(sep).join("/");
}

function isExcludedSourceFile(relFromSrc: string): boolean {
  const parts = relFromSrc.split("/");
  if (parts.includes("__tests__")) return true;
  const fileName = parts.at(-1) ?? "";
  if (
    fileName.endsWith(".d.ts") ||
    fileName.endsWith(".d.mts") ||
    fileName.endsWith(".d.cts") ||
    fileName.endsWith(".test.ts") ||
    fileName.endsWith(".test.tsx") ||
    fileName.endsWith(".spec.ts") ||
    fileName.endsWith(".spec.tsx") ||
    fileName.endsWith(".generated.ts") ||
    fileName.endsWith(".generated.tsx")
  ) {
    return true;
  }
  return false;
}

function isTestScriptPath(relPath: string): boolean {
  const parts = relPath.split("/");
  if (parts.includes("__tests__")) return true;
  const fileName = parts.at(-1) ?? "";
  return (
    fileName.endsWith(".test.ts") ||
    fileName.endsWith(".test.tsx") ||
    fileName.endsWith(".test.mjs") ||
    fileName.endsWith(".test.js") ||
    fileName.endsWith(".spec.ts") ||
    fileName.endsWith(".spec.tsx") ||
    fileName.endsWith(".integration.ts")
  );
}

function walkFiles(
  dir: string,
  predicate: (absPath: string, relFromDir: string) => boolean,
  baseDir: string = dir,
  out: string[] = [],
): string[] {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const abs = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) {
        walkFiles(abs, predicate, baseDir, out);
      }
      continue;
    }
    if (!entry.isFile()) continue;
    const rel = toPosix(relative(baseDir, abs));
    if (predicate(abs, rel)) out.push(abs);
  }
  return out;
}

function stripKnownExtension(target: string): string {
  for (const ext of [
    ".d.ts",
    ".d.mts",
    ".d.cts",
    ".mjs",
    ".cjs",
    ".js",
    ".tsx",
    ".ts",
    ".mts",
    ".cts",
  ]) {
    if (target.endsWith(ext)) return target.slice(0, -ext.length);
  }
  return target;
}

/**
 * Resolves a relative specifier from `fromFile` (absolute path) against a set of
 * known absolute source files. Handles NodeNext `.js`/`.mjs`/`.cjs` -> `.ts`/`.tsx`
 * mapping, extensionless imports, and directory `/index.ts(x)` resolution.
 */
export function resolveRelativeSource(
  fromFile: string,
  specifier: string,
  existingFiles: ReadonlySet<string>,
): string | null {
  if (!specifier.startsWith(".")) return null;
  const cleanSpec = specifier.split(/[?#]/, 1)[0] ?? specifier;
  const rawTarget = resolve(dirname(fromFile), cleanSpec);
  const candidates = new Set<string>();
  candidates.add(rawTarget);

  const withoutExt = stripKnownExtension(rawTarget);
  for (const ext of SOURCE_EXTENSIONS) {
    candidates.add(`${withoutExt}${ext}`);
    candidates.add(join(rawTarget, `index${ext}`));
    if (withoutExt !== rawTarget) {
      candidates.add(join(withoutExt, `index${ext}`));
    }
  }

  for (const candidate of candidates) {
    if (existingFiles.has(candidate)) return candidate;
  }
  return null;
}

function isImportMetaUrl(node: ts.Expression): boolean {
  return (
    ts.isPropertyAccessExpression(node) &&
    node.name.text === "url" &&
    ts.isMetaProperty(node.expression) &&
    node.expression.keywordToken === ts.SyntaxKind.ImportKeyword &&
    node.expression.name.text === "meta"
  );
}

const MODULE_BUILTINS = new Set(["module", "node:module"]);

type LoaderBindingKind = "shadowed" | "module-namespace" | "create-require-fn" | "require-fn";

interface SpecifierScope {
  constStrings: ReadonlyMap<string, string>;
  loaders: ReadonlyMap<string, LoaderBindingKind>;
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

function resolveStringExpression(
  node: ts.Node | undefined,
  constStrings: ReadonlyMap<string, string>,
): string | undefined {
  if (node === undefined || !ts.isExpression(node)) return undefined;
  const inner = unwrapExpression(node);
  if (ts.isStringLiteralLike(inner)) return inner.text;
  if (ts.isIdentifier(inner)) return constStrings.get(inner.text);
  return undefined;
}

function isModuleNamespaceExpr(expr: ts.Expression, scope: SpecifierScope): boolean {
  const inner = unwrapExpression(expr);
  if (ts.isIdentifier(inner) && scope.loaders.get(inner.text) === "module-namespace") return true;
  if (ts.isAwaitExpression(inner)) return isModuleNamespaceExpr(inner.expression, scope);
  if (ts.isCallExpression(inner)) {
    const isDynamic = inner.expression.kind === ts.SyntaxKind.ImportKeyword;
    const isReq = isRequireFnExpr(inner.expression, scope);
    const spec = resolveStringExpression(inner.arguments[0], scope.constStrings);
    return (isDynamic || isReq) && spec !== undefined && MODULE_BUILTINS.has(spec);
  }
  return false;
}

function isCreateRequireFnExpr(expr: ts.Expression, scope: SpecifierScope): boolean {
  const inner = unwrapExpression(expr);
  if (ts.isIdentifier(inner)) {
    const bound = scope.loaders.get(inner.text);
    if (bound === "create-require-fn") return true;
    if (bound !== undefined) return false;
    return inner.text === "createRequire";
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

function isCreateRequireCall(expr: ts.Expression, scope: SpecifierScope): boolean {
  const inner = unwrapExpression(expr);
  return ts.isCallExpression(inner) && isCreateRequireFnExpr(inner.expression, scope);
}

function isRequireFnExpr(expr: ts.Expression, scope: SpecifierScope): boolean {
  const inner = unwrapExpression(expr);
  if (isCreateRequireCall(inner, scope)) return true;
  if (ts.isIdentifier(inner)) {
    const bound = scope.loaders.get(inner.text);
    if (bound === "require-fn") return true;
    if (bound !== undefined) return false;
    return inner.text === "require";
  }
  return false;
}

function isConstScopeNode(node: ts.Node): boolean {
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

function shadowNames(
  name: ts.BindingName,
  constStrings: Map<string, string>,
  loaders: Map<string, LoaderBindingKind>,
): void {
  if (ts.isIdentifier(name)) {
    constStrings.delete(name.text);
    loaders.set(name.text, "shadowed");
  } else {
    for (const el of name.elements) {
      if (ts.isBindingElement(el)) shadowNames(el.name, constStrings, loaders);
    }
  }
}

function recordLoaderVarDecl(
  decl: ts.VariableDeclaration,
  isConst: boolean,
  constStrings: Map<string, string>,
  loaders: Map<string, LoaderBindingKind>,
): void {
  const scope: SpecifierScope = { constStrings, loaders };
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
      if (isCreateRequireCall(init, scope) || isRequireFnExpr(init, scope)) {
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
        loaders.set(el.name.text, "create-require-fn");
        constStrings.delete(el.name.text);
      } else {
        shadowNames(el.name, constStrings, loaders);
      }
    }
    return;
  }
  shadowNames(decl.name, constStrings, loaders);
}

function extendSpecifierScope(node: ts.Node, parent: SpecifierScope): SpecifierScope {
  if (!isConstScopeNode(node)) return parent;
  const constStrings = new Map(parent.constStrings);
  const loaders = new Map(parent.loaders);

  if (ts.isFunctionLike(node)) {
    if (
      (ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node)) &&
      node.name !== undefined
    ) {
      constStrings.delete(node.name.text);
      loaders.set(node.name.text, "shadowed");
    }
    for (const param of node.parameters) shadowNames(param.name, constStrings, loaders);
  }
  if (ts.isCatchClause(node) && node.variableDeclaration) {
    shadowNames(node.variableDeclaration.name, constStrings, loaders);
  }
  if (
    (ts.isForStatement(node) || ts.isForInStatement(node) || ts.isForOfStatement(node)) &&
    node.initializer &&
    ts.isVariableDeclarationList(node.initializer)
  ) {
    const isConst = (node.initializer.flags & ts.NodeFlags.Const) !== 0;
    for (const decl of node.initializer.declarations) {
      recordLoaderVarDecl(decl, isConst, constStrings, loaders);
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
          loaders.set(stmt.importClause.name.text, isModule ? "module-namespace" : "shadowed");
          constStrings.delete(stmt.importClause.name.text);
        }
        const named = stmt.importClause.namedBindings;
        if (named && ts.isNamespaceImport(named)) {
          loaders.set(named.name.text, isModule ? "module-namespace" : "shadowed");
          constStrings.delete(named.name.text);
        } else if (named && ts.isNamedImports(named)) {
          for (const spec of named.elements) {
            if (spec.isTypeOnly) continue;
            const imported = spec.propertyName?.text ?? spec.name.text;
            loaders.set(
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
        loaders.set(stmt.name.text, isModule ? "module-namespace" : "shadowed");
        constStrings.delete(stmt.name.text);
      } else if (ts.isVariableStatement(stmt)) {
        const isConst = (stmt.declarationList.flags & ts.NodeFlags.Const) !== 0;
        for (const decl of stmt.declarationList.declarations) {
          recordLoaderVarDecl(decl, isConst, constStrings, loaders);
        }
      } else if ((ts.isFunctionDeclaration(stmt) || ts.isClassDeclaration(stmt)) && stmt.name) {
        constStrings.delete(stmt.name.text);
        loaders.set(stmt.name.text, "shadowed");
      }
    }
  }
  return { constStrings, loaders };
}

/**
 * Extracts all static and dynamic module specifiers referenced by a TypeScript or
 * JavaScript file using the TypeScript compiler AST.
 */
export function collectModuleSpecifiers(source: string, filePath: string): string[] {
  const kind =
    filePath.endsWith(".tsx") || filePath.endsWith(".jsx")
      ? ts.ScriptKind.TSX
      : filePath.endsWith(".js") || filePath.endsWith(".mjs") || filePath.endsWith(".cjs")
        ? ts.ScriptKind.JS
        : ts.ScriptKind.TS;
  const parsed = ts.createSourceFile(filePath, source, ts.ScriptTarget.ESNext, true, kind);
  const found: string[] = [];

  const recordLiteral = (node: ts.Node | undefined): void => {
    if (node !== undefined && ts.isStringLiteralLike(node)) {
      found.push(node.text);
    }
  };

  const recordExpression = (
    node: ts.Node | undefined,
    constStrings: ReadonlyMap<string, string>,
  ): void => {
    const resolved = resolveStringExpression(node, constStrings);
    if (resolved !== undefined) found.push(resolved);
  };

  const visit = (node: ts.Node, scope: SpecifierScope): void => {
    const nextScope = extendSpecifierScope(node, scope);

    if (ts.isImportDeclaration(node)) {
      recordLiteral(node.moduleSpecifier);
    } else if (ts.isExportDeclaration(node)) {
      recordLiteral(node.moduleSpecifier);
    } else if (ts.isImportEqualsDeclaration(node)) {
      if (ts.isExternalModuleReference(node.moduleReference)) {
        recordLiteral(node.moduleReference.expression);
      }
    } else if (ts.isImportTypeNode(node)) {
      if (ts.isLiteralTypeNode(node.argument)) {
        recordLiteral(node.argument.literal);
      }
    } else if (ts.isCallExpression(node)) {
      const isDynamicImport = node.expression.kind === ts.SyntaxKind.ImportKeyword;
      const isRequire = isRequireFnExpr(node.expression, nextScope);
      if (isDynamicImport || isRequire) {
        recordExpression(node.arguments[0], nextScope.constStrings);
      }
    } else if (
      ts.isNewExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === "URL" &&
      node.arguments !== undefined &&
      node.arguments.length >= 2 &&
      node.arguments[1] !== undefined &&
      isImportMetaUrl(node.arguments[1])
    ) {
      recordExpression(node.arguments[0], nextScope.constStrings);
    }
    ts.forEachChild(node, (child) => visit(child, nextScope));
  };

  visit(parsed, { constStrings: new Map(), loaders: new Map() });
  return found;
}

function collectStringLeaves(value: unknown, out: string[] = []): string[] {
  if (typeof value === "string") {
    out.push(value);
  } else if (Array.isArray(value)) {
    for (const item of value) collectStringLeaves(item, out);
  } else if (value !== null && typeof value === "object") {
    for (const entry of Object.values(value)) collectStringLeaves(entry, out);
  }
  return out;
}

function globToRegExp(pattern: string): RegExp {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  const regexBody = escaped.replaceAll("**", "\0").replaceAll("*", "[^/]*").replaceAll("\0", ".*");
  return new RegExp(`^${regexBody}$`);
}

function mapTargetToWorkspaceSources(workspace: WorkspaceInfo, rawTarget: string): string[] {
  const normalized = rawTarget.replaceAll("\\", "/").replace(/^\.\//, "");
  let srcRelative: string | null = null;
  if (normalized.startsWith("dist/")) {
    srcRelative = `src/${normalized.slice("dist/".length)}`;
  } else if (normalized.startsWith("src/")) {
    srcRelative = normalized;
  } else {
    return [];
  }

  if (srcRelative.includes("*")) {
    const stemPattern = stripKnownExtension(srcRelative);
    const matcher = globToRegExp(stemPattern);
    const matched: string[] = [];
    for (const absFile of workspace.sourceFiles) {
      const rel = toPosix(relative(workspace.dir, absFile));
      const relStem = stripKnownExtension(rel);
      if (matcher.test(rel) || matcher.test(relStem)) {
        matched.push(absFile);
      }
    }
    return matched;
  }

  const absGuess = resolve(workspace.dir, srcRelative);
  const withoutExt = stripKnownExtension(absGuess);
  const candidates = [
    absGuess,
    ...SOURCE_EXTENSIONS.map((ext) => `${withoutExt}${ext}`),
    ...SOURCE_EXTENSIONS.map((ext) => join(absGuess, `index${ext}`)),
    ...SOURCE_EXTENSIONS.map((ext) => join(withoutExt, `index${ext}`)),
  ];
  for (const candidate of candidates) {
    if (workspace.sourceFiles.has(candidate)) return [candidate];
  }
  return [];
}

function collectConfigStringLiterals(
  filePath: string,
  propertyNames: ReadonlySet<string>,
): string[] {
  if (!existsSync(filePath)) return [];
  const source = readFileSync(filePath, "utf8");
  const kind =
    filePath.endsWith(".mjs") || filePath.endsWith(".js") ? ts.ScriptKind.JS : ts.ScriptKind.TS;
  const parsed = ts.createSourceFile(filePath, source, ts.ScriptTarget.ESNext, true, kind);
  const values: string[] = [];

  const collectExpr = (expr: ts.Expression): void => {
    if (ts.isStringLiteralLike(expr)) {
      values.push(expr.text);
    } else if (ts.isArrayLiteralExpression(expr)) {
      for (const el of expr.elements) {
        if (ts.isExpression(el)) collectExpr(el);
      }
    } else if (ts.isObjectLiteralExpression(expr)) {
      for (const prop of expr.properties) {
        if (ts.isPropertyAssignment(prop)) collectExpr(prop.initializer);
      }
    }
  };

  const visit = (node: ts.Node): void => {
    if (ts.isPropertyAssignment(node)) {
      const name =
        ts.isIdentifier(node.name) || ts.isStringLiteralLike(node.name) ? node.name.text : null;
      if (name !== null && propertyNames.has(name)) {
        collectExpr(node.initializer);
      }
    }
    ts.forEachChild(node, visit);
  };

  visit(parsed);
  return values;
}

function extractCommandPaths(command: string): string[] {
  const matches = command.match(/(?:\.?\/)?(?:[\w@.-]+\/)*(?:src|dist)\/[\w./*-]+/g);
  return matches ?? [];
}

function collectRootsFromScriptCommand(
  command: string,
  workspaces: readonly WorkspaceInfo[],
  byName: ReadonlyMap<string, WorkspaceInfo>,
  defaultWorkspace: WorkspaceInfo | null,
  root: string,
  roots: Set<string>,
): void {
  const filterMatch = command.match(/--filter(?:=|\s+)(['"]?)([^\s'"]+)\1/);
  const filteredName = filterMatch?.[2]?.replace(/\.\.\.$/, "");
  const targetWorkspace =
    (filteredName !== undefined ? byName.get(filteredName) : undefined) ?? defaultWorkspace;

  for (const rawPath of extractCommandPaths(command)) {
    const clean = rawPath.replace(/['",;)]+$/, "").replace(/^\.\//, "");
    if (targetWorkspace !== null) {
      for (const found of mapTargetToWorkspaceSources(targetWorkspace, clean)) {
        roots.add(found);
      }
    }
    for (const ws of workspaces) {
      if (clean.startsWith(`${ws.relDir}/`)) {
        const sub = clean.slice(ws.relDir.length + 1);
        for (const found of mapTargetToWorkspaceSources(ws, sub)) {
          roots.add(found);
        }
      }
      const wsBase = basename(ws.dir);
      if (clean.startsWith(`${wsBase}/`)) {
        const sub = clean.slice(wsBase.length + 1);
        for (const found of mapTargetToWorkspaceSources(ws, sub)) {
          roots.add(found);
        }
      }
    }
    const absFromRoot = resolve(root, clean);
    for (const ws of workspaces) {
      if (ws.sourceFiles.has(absFromRoot)) roots.add(absFromRoot);
    }
  }
}

function collectRootsFromDockerfile(
  dockerfilePath: string,
  workspaces: readonly WorkspaceInfo[],
  defaultWorkspace: WorkspaceInfo | null,
  roots: Set<string>,
): void {
  if (!existsSync(dockerfilePath)) return;
  const content = readFileSync(dockerfilePath, "utf8");
  for (const line of content.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.startsWith("#")) continue;
    const tokens = trimmed.match(
      /(?:\.?\/)?(?:[\w.-]+\/)*(?:src|dist)\/[\w./*-]+\.(?:ts|tsx|js|mjs|cjs)/g,
    );
    if (!tokens) continue;
    for (const token of tokens) {
      if (defaultWorkspace !== null) {
        for (const found of mapTargetToWorkspaceSources(defaultWorkspace, token)) {
          roots.add(found);
        }
      }
      const clean = token.replace(/^\.\//, "");
      for (const ws of workspaces) {
        if (clean.startsWith(`${ws.relDir}/`)) {
          const sub = clean.slice(ws.relDir.length + 1);
          for (const found of mapTargetToWorkspaceSources(ws, sub)) {
            roots.add(found);
          }
        }
      }
    }
  }
}

function discoverWorkspaces(root: string): WorkspaceInfo[] {
  const workspaces: WorkspaceInfo[] = [];
  for (const group of WORKSPACE_GROUPS) {
    const groupDir = join(root, group);
    if (!existsSync(groupDir) || !statSync(groupDir).isDirectory()) continue;
    for (const entry of readdirSync(groupDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const wsDir = join(groupDir, entry.name);
      const manifestPath = join(wsDir, "package.json");
      const srcDir = join(wsDir, "src");
      if (!existsSync(manifestPath) || !existsSync(srcDir) || !statSync(srcDir).isDirectory()) {
        continue;
      }
      const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as PackageManifest;
      const relDir = toPosix(relative(root, wsDir));
      const files = walkFiles(srcDir, (absPath, relFromSrc) => {
        if (!SOURCE_EXTENSIONS.some((ext) => absPath.endsWith(ext))) return false;
        return !isExcludedSourceFile(relFromSrc);
      });
      workspaces.push({
        group,
        dir: wsDir,
        relDir,
        name:
          typeof manifest.name === "string" && manifest.name.length > 0 ? manifest.name : relDir,
        manifest,
        sourceFiles: new Set(files),
      });
    }
  }
  return workspaces;
}

function collectWorkspaceDeclaredRoots(
  ws: WorkspaceInfo,
  allWorkspaces: readonly WorkspaceInfo[],
  byName: ReadonlyMap<string, WorkspaceInfo>,
  root: string,
  roots: Set<string>,
): void {
  let declaredForWorkspace = 0;
  const addRoot = (absPath: string): void => {
    roots.add(absPath);
    if (ws.sourceFiles.has(absPath)) declaredForWorkspace += 1;
  };

  const declaredTargets = [
    ...collectStringLeaves(ws.manifest.exports),
    ...collectStringLeaves(ws.manifest.main),
    ...collectStringLeaves(ws.manifest.module),
    ...collectStringLeaves(ws.manifest.bin),
  ];
  for (const target of declaredTargets) {
    for (const found of mapTargetToWorkspaceSources(ws, target)) {
      addRoot(found);
    }
  }

  // Integration extension manifest (`manifest.json` backend/frontend entries).
  const extManifestPath = join(ws.dir, "manifest.json");
  if (existsSync(extManifestPath)) {
    const extManifest = JSON.parse(readFileSync(extManifestPath, "utf8")) as IntegrationManifest;
    for (const target of [
      ...collectStringLeaves(extManifest.backend?.entry),
      ...collectStringLeaves(extManifest.frontend?.entry),
    ]) {
      for (const found of mapTargetToWorkspaceSources(ws, target)) {
        addRoot(found);
      }
    }
  }

  // Build and schema configs (`tsup.config.*`, `build.*`, `drizzle.config.*`).
  for (const cfg of ["tsup.config.ts", "tsup.config.mts", "tsup.config.mjs", "tsup.config.js"]) {
    for (const entry of collectConfigStringLiterals(
      join(ws.dir, cfg),
      new Set(["entry", "entryPoints"]),
    )) {
      for (const found of mapTargetToWorkspaceSources(ws, entry)) {
        addRoot(found);
      }
    }
  }
  for (const cfg of ["build.mjs", "build.ts", "build.js"]) {
    const wsBase = basename(ws.dir);
    for (const entry of collectConfigStringLiterals(
      join(ws.dir, cfg),
      new Set(["entryPoints", "entry"]),
    )) {
      const trimmed = entry.startsWith(`${wsBase}/`) ? entry.slice(wsBase.length + 1) : entry;
      for (const found of mapTargetToWorkspaceSources(ws, trimmed)) {
        addRoot(found);
      }
    }
  }
  for (const cfg of [
    "drizzle.config.ts",
    "drizzle.config.mts",
    "drizzle.config.mjs",
    "drizzle.config.js",
  ]) {
    for (const schema of collectConfigStringLiterals(join(ws.dir, cfg), new Set(["schema"]))) {
      for (const found of mapTargetToWorkspaceSources(ws, schema)) {
        addRoot(found);
      }
    }
  }

  // Workspace `package.json` scripts and Dockerfiles.
  const discoveredFromMeta = new Set<string>();
  for (const command of collectStringLeaves(ws.manifest.scripts)) {
    collectRootsFromScriptCommand(command, allWorkspaces, byName, ws, root, discoveredFromMeta);
  }
  for (const entry of readdirSync(ws.dir, { withFileTypes: true })) {
    if (entry.isFile() && entry.name.startsWith("Dockerfile")) {
      collectRootsFromDockerfile(join(ws.dir, entry.name), allWorkspaces, ws, discoveredFromMeta);
    }
  }
  for (const found of discoveredFromMeta) {
    addRoot(found);
  }

  // Documented service contract roots (e.g. `services/*/src/openapi.ts` verified against `openapi.json`).
  if (ws.group === "services") {
    for (const relEntry of SERVICE_CONTRACT_ENTRIES) {
      const absEntry = resolve(ws.dir, relEntry);
      if (ws.sourceFiles.has(absEntry)) roots.add(absEntry);
    }
  }

  // Fallback only for workspaces that declare no explicit entrypoints at all.
  if (declaredForWorkspace === 0) {
    for (const relEntry of FALLBACK_ENTRIES) {
      const absEntry = resolve(ws.dir, relEntry);
      if (ws.sourceFiles.has(absEntry)) roots.add(absEntry);
    }
  }
}

function collectRootsFromExternalScripts(
  scriptDirs: readonly string[],
  allSourceFiles: ReadonlySet<string>,
  roots: Set<string>,
): void {
  for (const dir of scriptDirs) {
    if (!existsSync(dir) || !statSync(dir).isDirectory()) continue;
    const files = walkFiles(dir, (absPath, rel) => {
      if (!SCRIPT_EXTENSIONS.some((ext) => absPath.endsWith(ext))) return false;
      if (absPath.endsWith(".d.ts") || absPath.endsWith(".d.mts")) return false;
      return !isTestScriptPath(rel);
    });
    for (const file of files) {
      const source = readFileSync(file, "utf8");
      for (const spec of collectModuleSpecifiers(source, file)) {
        const resolved = resolveRelativeSource(file, spec, allSourceFiles);
        if (resolved !== null) roots.add(resolved);
      }
    }
  }
}

function resolveWorkspacePackageImport(
  specifier: string,
  byName: ReadonlyMap<string, WorkspaceInfo>,
): string[] {
  if (specifier.startsWith(".") || specifier.startsWith("/") || specifier.startsWith("node:")) {
    return [];
  }
  const parts = specifier.split("/");
  const pkgName = specifier.startsWith("@") ? `${parts[0]}/${parts[1] ?? ""}` : (parts[0] ?? "");
  const ws = byName.get(pkgName);
  if (!ws) return [];
  const subpath = specifier.slice(pkgName.length);
  if (subpath === "" || subpath === "/") {
    return [
      ...collectStringLeaves(ws.manifest.exports),
      ...collectStringLeaves(ws.manifest.main),
    ].flatMap((t) => mapTargetToWorkspaceSources(ws, t));
  }
  const cleanSub = subpath.replace(/^\//, "");
  return [
    ...mapTargetToWorkspaceSources(ws, `src/${cleanSub}`),
    ...mapTargetToWorkspaceSources(ws, cleanSub),
  ];
}

export function checkDeadFiles(root: string = ROOT): DeadFilesReport {
  const workspaces = discoverWorkspaces(root);
  const byName = new Map<string, WorkspaceInfo>();
  const allSourceFiles = new Set<string>();
  const ownerOf = new Map<string, WorkspaceInfo>();

  for (const ws of workspaces) {
    byName.set(ws.name, ws);
    for (const file of ws.sourceFiles) {
      allSourceFiles.add(file);
      ownerOf.set(file, ws);
    }
  }

  const roots = new Set<string>();

  for (const ws of workspaces) {
    collectWorkspaceDeclaredRoots(ws, workspaces, byName, root, roots);
  }

  // Root and group `package.json` scripts and root Dockerfiles.
  for (const manifestPath of [
    join(root, "package.json"),
    join(root, "integrations", "package.json"),
  ]) {
    if (!existsSync(manifestPath)) continue;
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as PackageManifest;
    for (const command of collectStringLeaves(manifest.scripts)) {
      collectRootsFromScriptCommand(command, workspaces, byName, null, root, roots);
    }
  }
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (entry.isFile() && entry.name.startsWith("Dockerfile")) {
      collectRootsFromDockerfile(join(root, entry.name), workspaces, null, roots);
    }
  }

  // Repository `scripts/` and per-workspace `scripts/` (non-test).
  const scriptDirs = [join(root, "scripts"), ...workspaces.map((ws) => join(ws.dir, "scripts"))];
  collectRootsFromExternalScripts(scriptDirs, allSourceFiles, roots);

  // BFS from entry roots across static and dynamic imports/re-exports.
  const reachable = new Set<string>();
  const queue: string[] = [];
  for (const entry of roots) {
    if (allSourceFiles.has(entry) && !reachable.has(entry)) {
      reachable.add(entry);
      queue.push(entry);
    }
  }

  for (let i = 0; i < queue.length; i++) {
    const current = queue[i];
    if (current === undefined) continue;
    const source = readFileSync(current, "utf8");
    for (const spec of collectModuleSpecifiers(source, current)) {
      const relativeTarget = resolveRelativeSource(current, spec, allSourceFiles);
      if (relativeTarget !== null && !reachable.has(relativeTarget)) {
        reachable.add(relativeTarget);
        queue.push(relativeTarget);
      }
      for (const pkgTarget of resolveWorkspacePackageImport(spec, byName)) {
        if (allSourceFiles.has(pkgTarget) && !reachable.has(pkgTarget)) {
          reachable.add(pkgTarget);
          queue.push(pkgTarget);
        }
      }
    }
  }

  const orphans: DeadFileFinding[] = [];
  for (const file of [...allSourceFiles].sort()) {
    if (reachable.has(file)) continue;
    const ws = ownerOf.get(file);
    if (!ws) continue;
    orphans.push({
      workspace: ws.relDir,
      packageName: ws.name,
      file: toPosix(relative(root, file)),
    });
  }

  return {
    workspaces: workspaces.length,
    scannedFiles: allSourceFiles.size,
    entryRoots: roots.size,
    orphans,
  };
}

function main(): void {
  const report = checkDeadFiles();
  if (report.orphans.length > 0) {
    console.error(`Dead-files check failed (${report.orphans.length} orphan file(s)):`);
    for (const orphan of report.orphans) {
      console.error(`  ${orphan.file} (${orphan.packageName})`);
    }
    console.error(
      "Fix: Remove unused orphan source files, import them from a production entrypoint, or declare intentional entrypoints in `package.json` (`exports`/`bin`/`scripts`) or `tsup.config.ts`.",
    );
    process.exitCode = 1;
    return;
  }
  console.log(
    `✓ dead-files check passed: ${report.scannedFiles} source files across ${report.workspaces} workspaces (${report.entryRoots} entry roots), 0 orphans`,
  );
}

const entrypoint = process.argv[1] ? resolve(process.argv[1]) : undefined;
if (entrypoint === fileURLToPath(import.meta.url)) main();
