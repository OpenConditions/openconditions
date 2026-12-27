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
import { extendLoaderScope, isRequireFnExpr, type LoaderScope } from "./lib/module-loaders.ts";
import { resolveStringExpression, scriptKindForFile } from "./lib/typescript-ast.ts";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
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
  const visit = (node: ts.Node, scope: LoaderScope): void => {
    const nextScope = extendLoaderScope(node, scope);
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
        record(resolveStringExpression(node.arguments[0], nextScope.constStrings), node, false);
      }
    }
    ts.forEachChild(node, (child) => visit(child, nextScope));
  };
  visit(parsed, { policy: "declared-imports", loaders: new Map(), constStrings: new Map() });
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
