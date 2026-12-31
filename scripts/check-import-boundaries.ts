import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, posix } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { scriptKindForFile } from "./lib/typescript-ast.ts";

/**
 * Architecture import boundaries.
 *
 * These were ESLint `no-restricted-syntax` selectors. Biome has no equivalent
 * rule, and its `noRestrictedImports` misses two forms the boundaries have
 * always covered — `require()` and the `import("mod").Type` type expression —
 * so the checks live here, over the TypeScript AST. Working from the AST rather
 * than from text is what keeps a module name inside a comment or a string from
 * being reported.
 */

const ROOT = fileURLToPath(new URL("../", import.meta.url));

interface Boundary {
  id: string;
  pattern: RegExp;
  message: string;
}

const CONTAINERS: Boundary = {
  id: "containers",
  pattern: /^testcontainers$|^@testcontainers\//,
  message: "Import testcontainers only in *.integration.test.ts or *.integration.ts.",
};

const SPIKE: Boundary = {
  id: "spike",
  pattern: /^@openconditions\/probe-spike(?:\/|$)|^@divviup\/|(?:^|\/)probe-spike(?:\/|$)/,
  message: "Keep experimental probe dependencies in probe-spike or test-only code.",
};

const INGEST: Boundary = {
  id: "ingest",
  pattern:
    /^@openconditions\/ingest(?:\/|$)|(?:^|\/)services\/ingest(?:\/|$)|(?:^|\/)ingest\/src\//,
  message: "Use @openconditions/core/server or @openconditions/storage, not the ingest service.",
};

const SERVICES: Boundary = {
  id: "services",
  pattern:
    /^@openconditions\/(?:ingest|federation-api|contributions-api)(?:\/|$)|(?:^|\/)services\/[^/]+\/src\//,
  message:
    "Reusable packages must not depend on service internals; move shared code into a library package.",
};

const INTEGRATIONS: Boundary = {
  id: "integrations",
  pattern: /^@openconditions\/(?!contrib-client(?:\/|$))|(?:^|\/)(?:packages|services)\//,
  message:
    "OpenMapX integrations may import only @openconditions/contrib-client, @openmapx/* SDKs, and their own relative modules.",
};

const TRANSPORT: Boundary = {
  id: "transport",
  // `@openconditions/federation/admit` is the package's transport-free entry:
  // admitting a peer's record reads the registry, never the peer's health.
  pattern:
    /^@openconditions\/federation(?:\/(?!admit$)|$)|(?:^|\/)(?:peer-health|peer-blocklist|anomaly)(?:\.[cm]?[tj]s)?$|^\.\/rate(?:\.[cm]?[tj]s)?$/,
  message: "Event truth must remain independent of federation transport health.",
};

const CONFORMANCE_PACKAGE = /^@openconditions\/conformance(?:\/|$)/;

const CONFORMANCE: Boundary = {
  id: "conformance",
  pattern: CONFORMANCE_PACKAGE,
  message: "The conformance package fetches official schemas for tests; import it only from tests.",
};

const MODEL: Boundary = {
  id: "model",
  pattern: /^@openconditions\//,
  message: "The model package is the bottom layer: it imports no other OpenConditions package.",
};

const DOMAIN_MODEL: Boundary = {
  id: "domain-model",
  pattern: /^@openconditions\/(?!model(?:\/|$))/,
  message: "A domain model package holds pure definitions: it imports only @openconditions/model.",
};

const MODEL_REGISTRY: Boundary = {
  id: "model-registry",
  pattern: /^@openconditions\/(?!model(?:-[a-z0-9-]+)?(?:\/|$))/,
  message: "The production registry assembles model packages only.",
};

/** The domain parser packages, whose real parsers the registry's fit checks run over captured records. */
const DOMAIN_PARSERS = [
  "roads",
  "fuel",
  "parking",
  "charging",
  "cameras",
  "hazards",
  "weather",
  "vehicles",
  "border",
];

const MODEL_REGISTRY_TESTS: Boundary = {
  id: "model-registry-tests",
  pattern: new RegExp(
    `^@openconditions\\/(?!(?:model(?:-[a-z0-9-]+)?|${DOMAIN_PARSERS.join("|")})(?:\\/|$))`,
  ),
  message: "The registry's fit checks use model packages and the domain parser packages only.",
};

const ASSEMBLY: Boundary = {
  id: "assembly",
  pattern: /^@openconditions\/model-registry(?:\/|$)/,
  message:
    "Storage and domain packages build on the kernel; only services, publishers and scripts use the assembled registry.",
};

/**
 * Packages that must not import the assembled registry: storage, the ingest
 * framework the format decoders build on, the decoders and the domain parser
 * packages.
 */
const BELOW_ASSEMBLY = [
  "packages/core/",
  "packages/ingest-framework/",
  "packages/datex2/",
  "packages/ocpi/",
  ...DOMAIN_PARSERS.map((name) => `packages/${name}/`),
];

/** Packages whose code reads what providers answer. */
const READER_PACKAGES = [...DOMAIN_PARSERS, "datex2", "ocpi"];

const READER_CODE: Boundary = {
  id: "reader-code",
  pattern: /^@openconditions\/ingest-framework$/,
  message:
    "Readers run in a child without a network: import @openconditions/ingest-framework/importer.",
};

const READER_HOSTS: Boundary = {
  id: "reader-hosts",
  pattern: new RegExp(`^@openconditions\\/(?:${READER_PACKAGES.join("|")})(?:\\/test\\/.*)?$`),
  message:
    "Only an importer's child runs readers: import the domain's /descriptor and decode through services/ingest/src/importers.",
};

const IMPORTER_CHILD: Boundary = {
  id: "importer-child",
  pattern: /(?:^|\/)importers\/child\/|^\.\/child\//,
  message: "The child runtime is built into every importer; its host speaks the protocol instead.",
};

const CONTRACT: Boundary = {
  id: "importer-contract",
  pattern: /^@openconditions\//,
  message: "The importer contract is shared with other languages: it imports no other package.",
};

/** What every importer carries beside its readers. */
const IMPORTER_CHILD_ROOT = "services/ingest/src/importers/child/";

/** Resolvers that expand one feed into many run in the host, before any feed is polled. */
const HOST_CODE_IN_DOMAINS = ["packages/roads/src/catalog/", "packages/roads/src/resolvers.ts"];

/**
 * Host files that still import a domain or format package beside its
 * descriptor. A file leaves the list with its last such import.
 */
export const HOSTS_WITH_READERS: ReadonlySet<string> = new Set([
  // Sources that fetch, order or keep state in ways of their own.
  "services/ingest/src/pipeline/dwd-retained.ts",
  "services/ingest/src/pipeline/fintraffic-native.ts",
  "services/ingest/src/pipeline/geofa-ownership.ts",
  "services/ingest/src/pipeline/geonet.ts",
  "services/ingest/src/pipeline/jma-acquisition.ts",
  "services/ingest/src/pipeline/jma-admission.ts",
  "services/ingest/src/pipeline/jma-native-child.ts",
  "services/ingest/src/pipeline/jma-native-process.ts",
  "services/ingest/src/pipeline/jma-run.ts",
  "services/ingest/src/pipeline/jma-state-store.ts",
  "services/ingest/src/pipeline/smn-messages.ts",
  // OpenStreetMap extracts, which no feed names.
  "services/ingest/src/pipeline/osm-import.ts",
  "services/ingest/src/pipeline/osm-maxspeed.ts",
  "services/ingest/src/pipeline/osmium.ts",
  // Road network code that lives in the roads package and reads no payload.
  "packages/publishers/src/situation-cifs-schedule.ts",
  "packages/publishers/src/valhalla.ts",
  "services/ingest/src/api/traff-directions.ts",
  "services/ingest/src/path-offset.ts",
  "services/ingest/src/pipeline/baseline-store.ts",
  "services/ingest/src/pipeline/bind-records.ts",
  "services/ingest/src/pipeline/publish.ts",
  "services/ingest/src/pipeline/rebind.ts",
  "services/ingest/src/pipeline/run-finish.ts",
  "services/ingest/src/pipeline/sensor-candidates.ts",
  "services/ingest/src/pipeline/sensor-match.ts",
  "services/ingest/src/pipeline/travel-time-match.ts",
  "services/ingest/src/publish-routes.ts",
  // Checks and fixtures over captured payloads.
  "scripts/feeds-check.ts",
  "scripts/traff-interop/fixtures.ts",
]);

/** Files whose conclusions must not depend on federation transport health. */
const TRUTH_PATHS = [
  "packages/core/src/evidence.ts",
  "packages/core/src/crossSourceDedupe.ts",
  "packages/roads/src/evidence-policy.ts",
  "packages/federation/src/filter.ts",
  "packages/federation/src/record-filter.ts",
];

const TRUTH_DIRECTORIES = [
  "evidence",
  "reputation",
  "landing",
  "subclaim",
  "reviewer",
  "federation",
].map((area) => `services/contributions-api/src/${area}/`);

const isIntegrationFile = (path: string): boolean =>
  path.endsWith(".integration.ts") || path.endsWith(".integration.test.ts");

/** Test-adjacent code may reach for anything the production paths may not. */
const isTestFile = (path: string): boolean =>
  path.includes("/__tests__/") || path.endsWith(".test.ts") || path.endsWith(".integration.ts");

const isPackageOrServiceSource = (path: string): boolean =>
  /^(?:packages|services)\/[^/]+\/src\//.test(path);

const isTruthPath = (path: string): boolean =>
  TRUTH_PATHS.includes(path) || TRUTH_DIRECTORIES.some((directory) => path.startsWith(directory));

/** Which boundaries a file is held to, widest first. */
export function boundariesFor(path: string): Boundary[] {
  const boundaries: Boundary[] = [];
  if (!isIntegrationFile(path)) boundaries.push(CONTAINERS);
  if (path.startsWith("packages/model/")) boundaries.push(MODEL);
  else if (path.startsWith("packages/model-registry/")) {
    boundaries.push(isTestFile(path) ? MODEL_REGISTRY_TESTS : MODEL_REGISTRY);
  } else if (path.startsWith("packages/model-")) boundaries.push(DOMAIN_MODEL);
  if (BELOW_ASSEMBLY.some((root) => path.startsWith(root))) boundaries.push(ASSEMBLY);
  if (path.startsWith("packages/importer-contract/")) boundaries.push(CONTRACT);
  if (!isTestFile(path)) {
    if (READER_PACKAGES.some((name) => path.startsWith(`packages/${name}/src/`))) {
      if (!HOST_CODE_IN_DOMAINS.some((root) => path.startsWith(root))) boundaries.push(READER_CODE);
    } else if (!HOSTS_WITH_READERS.has(path) && !path.startsWith(IMPORTER_CHILD_ROOT)) {
      boundaries.push(READER_HOSTS);
    }
    if (path.startsWith("services/ingest/") && !path.startsWith(IMPORTER_CHILD_ROOT)) {
      boundaries.push(IMPORTER_CHILD);
    }
    if (path.startsWith("packages/storage/")) boundaries.push(ASSEMBLY);
    if (path.startsWith("packages/") && isPackageOrServiceSource(path)) boundaries.push(SERVICES);
    if (path.startsWith("integrations/") && !path.startsWith("integrations/acceptance/")) {
      boundaries.push(INTEGRATIONS);
    }
    if (isPackageOrServiceSource(path) && !path.startsWith("packages/conformance/")) {
      boundaries.push(CONFORMANCE);
    }
    if (isPackageOrServiceSource(path) && !path.startsWith("packages/probe-spike/")) {
      boundaries.push(SPIKE);
    }
    if (
      path.startsWith("services/contributions-api/src/") ||
      path.startsWith("services/federation/src/") ||
      path.startsWith("services/ingest-heavy/src/")
    ) {
      boundaries.push(INGEST);
    }
    if (isTruthPath(path)) {
      if (!boundaries.includes(INGEST)) boundaries.push(INGEST);
      boundaries.push(TRANSPORT);
    }
  }
  return boundaries;
}

export interface ImportBoundaryViolation {
  file: string;
  line: number;
  specifier: string;
  boundary: string;
  message: string;
}

const parse = (source: string, path: string): ts.SourceFile =>
  ts.createSourceFile(path, source, ts.ScriptTarget.ESNext, true, scriptKindForFile(path));

/** Every module specifier a file names, in any import, export or require form. */
function moduleSpecifiers(source: ts.SourceFile): { text: string; node: ts.Node }[] {
  const found: { text: string; node: ts.Node }[] = [];
  const record = (node: ts.Node | undefined, at: ts.Node): void => {
    if (node !== undefined && ts.isStringLiteralLike(node))
      found.push({ text: node.text, node: at });
  };
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      record(node.moduleSpecifier, node);
    } else if (ts.isImportEqualsDeclaration(node)) {
      if (ts.isExternalModuleReference(node.moduleReference)) {
        record(node.moduleReference.expression, node);
      }
    } else if (ts.isImportTypeNode(node)) {
      if (ts.isLiteralTypeNode(node.argument)) record(node.argument.literal, node);
    } else if (ts.isCallExpression(node)) {
      const isDynamicImport = node.expression.kind === ts.SyntaxKind.ImportKeyword;
      const isRequire = ts.isIdentifier(node.expression) && node.expression.text === "require";
      if (isDynamicImport || isRequire) record(node.arguments[0], node);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

/** `path` is repo-relative and posix-separated, as the scopes are written. */
export function importBoundaryViolations(source: string, path: string): ImportBoundaryViolation[] {
  const boundaries = boundariesFor(path);
  if (boundaries.length === 0) return [];
  const parsed = parse(source, path);
  const violations: ImportBoundaryViolation[] = [];
  for (const { text, node } of moduleSpecifiers(parsed)) {
    // One report per specifier, so a name caught by two boundaries is one
    // finding rather than a pile.
    // A test holds any layer to the standards' official schemas, the model
    // packages' included: the conformance package is outside the layering.
    if (isTestFile(path) && CONFORMANCE_PACKAGE.test(text)) continue;
    const boundary = boundaries.find((candidate) => candidate.pattern.test(text));
    if (boundary === undefined) continue;
    const { line } = parsed.getLineAndCharacterOfPosition(node.getStart(parsed));
    violations.push({
      file: path,
      line: line + 1,
      specifier: text,
      boundary: boundary.id,
      message: boundary.message,
    });
  }
  return violations;
}

/** The modules a file loads when it runs: a type-only import is erased. */
function loadedModules(source: string, path: string): string[] {
  return parse(source, path).statements.flatMap((node) => {
    const erased = ts.isImportDeclaration(node)
      ? node.importClause?.phaseModifier === ts.SyntaxKind.TypeKeyword
      : !ts.isExportDeclaration(node) || node.isTypeOnly;
    if (erased) return [];
    const { moduleSpecifier } = node as ts.ImportDeclaration | ts.ExportDeclaration;
    return moduleSpecifier !== undefined && ts.isStringLiteral(moduleSpecifier)
      ? [moduleSpecifier.text]
      : [];
  });
}

/** What a module a host loads for its data may import besides its own package's files. */
const DESCRIPTOR_IMPORTS =
  /^(?:@openconditions\/(?:ingest-framework\/importer|model(?:-[a-z0-9-]+)?)|zod|node:crypto)$/;
const RESOLVER_IMPORTS =
  /^(?:@openconditions\/(?:ingest-framework(?:\/importer)?|core|model(?:-[a-z0-9-]+)?)|zod|node:(?:crypto|path))$/;

/**
 * Follows a domain's host entries through every file they load, barrels
 * included: none may reach a module an importer binds, nor a package that
 * reads payloads. `read` gives a repo-relative file's text, undefined when
 * there is none.
 */
export function hostEntryViolations(
  domain: string,
  importers: readonly string[],
  read: (path: string) => string | undefined,
): ImportBoundaryViolation[] {
  const base = `packages/${domain}/src`;
  const local = (from: string, specifier: string) =>
    posix.join(posix.dirname(from), specifier).replace(/\.js$/, ".ts");
  const bound = new Set(
    importers.flatMap((path) => [
      path,
      ...loadedModules(read(path) ?? "", path)
        .filter((specifier) => specifier.startsWith("."))
        .map((specifier) => local(path, specifier)),
    ]),
  );
  const violations: ImportBoundaryViolation[] = [];
  for (const [entry, allowed] of [
    [`${base}/descriptor.ts`, DESCRIPTOR_IMPORTS],
    [`${base}/resolvers.ts`, RESOLVER_IMPORTS],
  ] as const) {
    const reached = new Set<string>([entry]);
    for (const path of reached) {
      const source = read(path);
      if (source === undefined || !path.endsWith(".ts")) continue;
      for (const specifier of loadedModules(source, path)) {
        const target = specifier.startsWith(".") ? local(path, specifier) : undefined;
        if (target !== undefined && !bound.has(target)) reached.add(target);
        else if (target !== undefined || !allowed.test(specifier)) {
          violations.push({
            file: path,
            line: source.slice(0, source.indexOf(`"${specifier}"`)).split("\n").length,
            specifier,
            boundary: "host-entry",
            message: `${entry} is loaded by hosts and must reach no reader code.`,
          });
        }
      }
    }
  }
  return violations;
}

const SKIP_DIRECTORIES = new Set([
  "node_modules",
  "dist",
  "build",
  "coverage",
  ".turbo",
  ".sdk",
  "drizzle",
]);
const SOURCE_FILE = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;

function sourceFiles(directory: string, out: string[] = []): string[] {
  for (const entry of readdirSync(join(ROOT, directory), { withFileTypes: true })) {
    const path = `${directory}/${entry.name}`;
    if (entry.isDirectory()) {
      if (!SKIP_DIRECTORIES.has(entry.name)) sourceFiles(path, out);
    } else if (SOURCE_FILE.test(entry.name) && !entry.name.endsWith(".d.ts")) {
      out.push(path);
    }
  }
  return out;
}

export function checkImportBoundaries(roots = ["packages", "services", "scripts", "integrations"]) {
  const violations: ImportBoundaryViolation[] = [];
  for (const root of roots) {
    for (const path of sourceFiles(root)) {
      violations.push(...importBoundaryViolations(readFileSync(join(ROOT, path), "utf8"), path));
    }
  }
  const read = (path: string) =>
    existsSync(join(ROOT, path)) ? readFileSync(join(ROOT, path), "utf8") : undefined;
  for (const domain of DOMAIN_PARSERS) {
    violations.push(
      ...hostEntryViolations(domain, sourceFiles(`packages/${domain}/src/importers`), read),
    );
  }
  for (const path of HOSTS_WITH_READERS) {
    const names = moduleSpecifiers(parse(read(path) ?? "", path));
    if (names.some(({ text }) => READER_HOSTS.pattern.test(text))) continue;
    violations.push({
      file: "scripts/check-import-boundaries.ts",
      line: 1,
      specifier: path,
      boundary: READER_HOSTS.id,
      message: "imports no reader any more; take it off HOSTS_WITH_READERS.",
    });
  }
  return violations;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const violations = checkImportBoundaries();
  for (const violation of violations) {
    console.error(
      `${violation.file}:${violation.line} ${violation.specifier} — ${violation.message}`,
    );
  }
  if (violations.length > 0) {
    console.error(`✗ ${violations.length} import boundary violation(s)`);
    console.error(
      "Fix: Import through the allowed lower-layer package (see scripts/check-import-boundaries.ts) rather than reaching across service, registry, or transport boundaries.",
    );
    process.exit(1);
  }
  console.log("✓ import boundaries respected");
}
