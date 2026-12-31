import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { isBuiltin } from "node:module";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import {
  type ArtifactIndex,
  capabilitiesOf,
  decodersOf,
  type ImporterArtifact,
  PROTOCOL_VERSION,
  type ServedSlot,
} from "@openconditions/importer-contract";
import { build, type Metafile } from "esbuild";
import {
  ARTIFACT_INDEX,
  type ArtifactSource,
  type InstalledArtifact,
} from "../src/importers/artifacts.js";
import { ImporterChild } from "../src/importers/child-process.js";
import { type FamilyDescriptor, families } from "../src/importers/registry.js";

/**
 * Builds the reader packages: one self-contained ESM file per family, holding
 * the family's readers, their vendored data and the child runtime, and an index
 * of what each serves. The bytes depend on the sources and the lockfile alone.
 */

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const RUNTIME = join(ROOT, "services/ingest/src/importers/child");

/** The builtins a reader package may name; what each may do is the permission model's to say. */
const BUILTINS = new Set([
  "buffer",
  "console",
  "crypto",
  "events",
  "fs",
  "stream",
  "string_decoder",
  "timers/promises",
  "url",
  "util",
  "v8",
  "zlib",
]);

/** Sources that must never travel in a reader package. */
const FORBIDDEN =
  /(?:^|\/)node_modules\/(?:undici|impit|postgres|fastify|croner|drizzle-orm|jsonc-parser)\/|^packages\/(?:storage|federation|publishers|model-registry)\/|^packages\/core\/dist\/server/;

/** Throws on an import or a source that would take a package beyond its own file. */
function checkClosure(family: string, meta: Metafile): void {
  for (const { imports } of Object.values(meta.outputs)) {
    for (const { path } of imports) {
      const name = path.replace(/^node:/, "");
      if (!isBuiltin(path)) throw new Error(`${family}: imports ${path}, which it does not carry`);
      if (!BUILTINS.has(name)) throw new Error(`${family}: imports the builtin ${name}`);
    }
  }
  const stray = Object.keys(meta.inputs).find((path) => FORBIDDEN.test(path));
  if (stray !== undefined) throw new Error(`${family}: carries ${stray}`);
}

const moduleName = (path: string) => JSON.stringify(path.split(sep).join("/"));

/** The module every package starts from: the seal first, so it runs before any reader module does. */
export const entryOf = (importer: string): string =>
  [
    `import ${moduleName(join(RUNTIME, "seal.ts"))};`,
    `import importer from ${moduleName(importer)};`,
    `import { serve } from ${moduleName(join(RUNTIME, "serve.ts"))};`,
    "await serve(importer);",
  ].join("\n");

/** One package's file as bytes, and the vendored data in it. */
async function bundle(
  family: string,
  contents: string,
): Promise<{ code: Buffer; data: ImporterArtifact["data"] }> {
  const { outputFiles, metafile } = await build({
    stdin: { contents, resolveDir: ROOT, sourcefile: `${family}.ts`, loader: "ts" },
    absWorkingDir: ROOT,
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node24",
    minifyWhitespace: true,
    minifySyntax: true,
    write: false,
    metafile: true,
    logLevel: "error",
  });
  checkClosure(family, metafile);
  const [output] = Object.values(metafile.outputs);
  const data = Object.entries(output?.inputs ?? {})
    .filter(([path, { bytesInOutput }]) => /^packages\/.*\.json$/.test(path) && bytesInOutput > 0)
    .map(([path]) => path)
    .sort();
  const [file] = outputFiles;
  if (file === undefined) throw new Error(`${family}: nothing was built`);
  return {
    code: Buffer.from(file.contents),
    data: await Promise.all(
      data.map(async (path) => {
        const bytes = await readFile(join(ROOT, path));
        return { path, digest: sha256(bytes), bytes: bytes.length };
      }),
    ),
  };
}

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

/** What a family's descriptors say its package serves. */
function declared(slots: FamilyDescriptor["slots"]): ServedSlot[] {
  return [...slots]
    .map(([slot, descriptor]) => {
      const decoders = decodersOf(descriptor).sort();
      return {
        slot,
        modes: [
          ...(["full", "status", "cell", "stream"] as const).filter((mode) =>
            descriptor.modes.includes(mode),
          ),
          ...(decoders.length > 0 ? (["reference"] as const) : []),
        ],
        decoders,
        plan: descriptor.operations !== undefined,
      };
    })
    .sort((a, b) => a.slot.localeCompare(b.slot));
}

/** Builds one package from its entry module and writes it to `directory`. */
export async function writeArtifact(opts: {
  family: string;
  entry: string;
  directory: string;
  /** The file's name, once its digest is known. */
  name: (digest: string) => string;
  slots: ServedSlot[];
  auxiliary?: readonly string[];
  stateful?: boolean;
}): Promise<InstalledArtifact> {
  const { family, directory, slots, auxiliary = [], stateful = false } = opts;
  const { code, data } = await bundle(family, opts.entry);
  const digest = sha256(code);
  const file = opts.name(digest);
  const path = join(directory, file);
  // Written aside and renamed, so two builds of one file never leave half of it.
  await mkdir(directory, { recursive: true });
  const partial = `${path}.${process.pid}.${Math.random().toString(36).slice(2)}`;
  await writeFile(partial, code);
  await rename(partial, path);
  return {
    family,
    target: "node",
    file,
    digest,
    bytes: code.length,
    capabilities: capabilitiesOf(slots, { state: stateful, auxiliary: auxiliary.length > 0 }),
    slots,
    ...(auxiliary.length > 0 ? { auxiliary: [...auxiliary] } : {}),
    data,
    path,
  };
}

/**
 * Builds one family, then starts the very file it wrote, as a host would: it
 * must run by itself and serve exactly what its descriptors declare.
 */
async function buildFamily(
  { family, domain, slots, auxiliary: operations }: FamilyDescriptor,
  directory: string,
  name: (digest: string) => string,
): Promise<InstalledArtifact> {
  const importer = join(
    ROOT,
    "packages",
    domain,
    "src/importers",
    `${family.slice(domain.length + 1)}.ts`,
  );
  if (!existsSync(importer)) {
    throw new Error(`${family}: the ${domain} domain has no ${relative(ROOT, importer)}`);
  }
  const served = declared(slots);
  const auxiliary = [...operations.keys()].sort();
  const artifact = await writeArtifact({
    family,
    entry: entryOf(importer),
    directory,
    name,
    slots: served,
    auxiliary,
    stateful: [...slots.values()].some(({ state }) => state !== undefined),
  });
  const child = await ImporterChild.start(artifact, {
    heapMb: 128,
    log: (line) => process.stderr.write(`${family}: ${line}\n`),
  });
  await child.kill();
  const serves = JSON.stringify([child.served, child.auxiliary]);
  const declares = JSON.stringify([served, auxiliary]);
  if (serves !== declares) {
    throw new Error(`${family}: serves ${serves}, its descriptors declare ${declares}`);
  }
  return artifact;
}

/** Builds every family into `directory`, a few at a time, and writes the index last. */
export async function buildImporters(directory: string): Promise<ArtifactIndex> {
  await rm(directory, { recursive: true, force: true });
  const queue = families();
  const artifacts: ImporterArtifact[] = [];
  const work = async () => {
    for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
      const name = `${next.family.replace("/", "-")}.mjs`;
      const { path: _, ...artifact } = await buildFamily(next, directory, () => name);
      artifacts.push(artifact);
    }
  };
  await Promise.all([work(), work(), work(), work()]);
  artifacts.sort((a, b) => a.family.localeCompare(b.family));
  const index: ArtifactIndex = { protocol: PROTOCOL_VERSION, artifacts };
  await writeFile(join(directory, ARTIFACT_INDEX), `${JSON.stringify(index, null, 2)}\n`);
  return index;
}

/** How long a checkout keeps the files of sources since edited: another run may still start them. */
const STALE_MS = 24 * 60 * 60 * 1000;

/** Drops a family's files of a day ago and before, but for the one just built. */
async function prune(directory: string, { family, file }: InstalledArtifact): Promise<void> {
  for (const name of await readdir(directory)) {
    if (name === file || !name.startsWith(`${family.replace("/", "-")}.`)) continue;
    const path = join(directory, name);
    const age = Date.now() - ((await stat(path).catch(() => undefined))?.mtimeMs ?? 0);
    if (age > STALE_MS) await rm(path, { force: true });
  }
}

/**
 * The readers of a source checkout: each family is built from the working
 * tree the first time it is asked for, so no step comes before a run or a test.
 */
export function sourceArtifacts(
  directory = join(ROOT, "node_modules/.cache/openconditions-importers"),
): ArtifactSource {
  const built = new Map<string, Promise<InstalledArtifact>>();
  const byFamily = new Map(families().map((entry) => [entry.family, entry]));
  return {
    current(family) {
      const known = built.get(family);
      if (known !== undefined) return known;
      const descriptor = byFamily.get(family);
      if (descriptor === undefined) {
        return Promise.reject(new Error(`no importer is installed for ${family}`));
      }
      const artifact = buildFamily(
        descriptor,
        directory,
        (digest) => `${family.replace("/", "-")}.${digest.slice(0, 16)}.mjs`,
      ).then(async (built) => {
        await prune(directory, built);
        return built;
      });
      built.set(family, artifact);
      return artifact;
    },
  };
}
