import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { copyFile, mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { isBuiltin } from "node:module";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import {
  type ArtifactIndex,
  capabilitiesOf,
  decodersOf,
  type ImporterArtifact,
  NATIVE_PLATFORMS,
  type NativePlatform,
  PROTOCOL_VERSION,
  type ServedSlot,
} from "@openconditions/importer-contract";
import { build, type Metafile } from "esbuild";
import {
  ARTIFACT_INDEX,
  type ArtifactSource,
  HOST_PLATFORM,
  type InstalledArtifact,
  nativeUnavailable,
} from "../src/importers/artifacts.js";
import { ImporterChild } from "../src/importers/child-process.js";
import { confineFile } from "../src/importers/confine.js";
import { type FamilyDescriptor, families } from "../src/importers/registry.js";

/**
 * Builds the reader packages: one self-contained ESM file per family, holding
 * the family's readers, their vendored data and the child runtime, and an index
 * of what each serves. The bytes depend on the sources and the lockfile alone.
 * The executables of native families are taken from `importers/dist`, where
 * `importers/build.sh` puts them.
 */

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const RUNTIME = join(ROOT, "services/ingest/src/importers/child");
/** The native readers by platform, as `importers/build.sh` leaves them. */
const NATIVE = join(ROOT, "importers/dist");
/** The licences of what is linked into them, which travel along. */
const NATIVE_NOTICES = "native-notices.txt";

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
        ...(descriptor.state
          ? { state: { version: descriptor.state.version, reads: [...descriptor.state.reads] } }
          : {}),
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
}): Promise<InstalledArtifact> {
  const { family, directory, slots, auxiliary = [] } = opts;
  const { code, data } = await bundle(family, opts.entry);
  const digest = sha256(code);
  const file = opts.name(digest);
  return {
    family,
    target: "node",
    file,
    digest,
    bytes: code.length,
    capabilities: capabilitiesOf(slots, auxiliary),
    slots,
    ...(auxiliary.length > 0 ? { auxiliary: [...auxiliary] } : {}),
    data,
    path: await place(directory, file, code),
  };
}

/** Writes a file aside and renames it, so two builds of one never leave half of it. */
async function place(directory: string, file: string, bytes: Buffer, mode = 0o644) {
  const path = join(directory, file);
  await mkdir(directory, { recursive: true });
  const partial = `${path}.${process.pid}.${Math.random().toString(36).slice(2)}`;
  await writeFile(partial, bytes, { mode });
  await rename(partial, path);
  return path;
}

/** How an ELF file names the CPU of each platform. */
const ELF_MACHINE: Readonly<Record<NativePlatform, number>> = {
  "linux-arm64-static": 0xb7,
  "linux-x64-static": 0x3e,
};
const ELF_INTERPRETER = 3;

/** Throws unless the bytes are an executable for `platform` that loads no other. */
export function checkExecutable(bytes: Buffer, platform: NativePlatform): void {
  // 64-bit, little-endian: the only kind either platform has.
  if (bytes.length < 64 || bytes.readUInt32BE(0) !== 0x7f454c46 || bytes.readUInt16BE(4) !== 0x0201)
    throw new Error("is no 64-bit executable");
  if (bytes.readUInt16LE(18) !== ELF_MACHINE[platform]) throw new Error("is for another CPU");
  const headers = Number(bytes.readBigUInt64LE(32));
  const [size, count] = [bytes.readUInt16LE(54), bytes.readUInt16LE(56)];
  for (let i = 0; i < count; i++) {
    if (bytes.readUInt32LE(headers + i * size) === ELF_INTERPRETER) {
      throw new Error("is not static: it names a loader");
    }
  }
}

/** The executables built of a native family, each placed under a name that says for what. */
async function nativeArtifacts(
  { family, slots }: FamilyDescriptor,
  directory: string,
): Promise<InstalledArtifact[]> {
  const name = family.replace("/", "-");
  const served = declared(slots);
  const found: InstalledArtifact[] = [];
  for (const platform of NATIVE_PLATFORMS) {
    const source = join(NATIVE, platform, name);
    if (!existsSync(source)) continue;
    const bytes = await readFile(source);
    try {
      checkExecutable(bytes, platform);
    } catch (err) {
      throw new Error(`${family}: ${relative(ROOT, source)} ${(err as Error).message}`);
    }
    const file = `${name}.${platform}`;
    const artifact: InstalledArtifact = {
      family,
      target: "native",
      platform,
      file,
      digest: sha256(bytes),
      bytes: bytes.length,
      capabilities: capabilitiesOf(served),
      slots: served,
      data: [],
      path: await place(directory, file, bytes, 0o755),
    };
    // One for another platform is as good as its build: nothing here runs it.
    if (platform === HOST_PLATFORM) await checkServed(artifact);
    found.push(artifact);
  }
  return found;
}

/** Copies what the Node readers run under for each platform it is built for, and names those. */
async function placeConfines(directory: string): Promise<NativePlatform[]> {
  const placed: NativePlatform[] = [];
  for (const platform of NATIVE_PLATFORMS) {
    const source = join(NATIVE, platform, "confine");
    if (!existsSync(source)) continue;
    const bytes = await readFile(source);
    checkExecutable(bytes, platform);
    await place(directory, confineFile(platform), bytes, 0o755);
    placed.push(platform);
  }
  return placed;
}

/** Starts an artifact as a host would: it must run and serve what its index entry says. */
async function checkServed(artifact: InstalledArtifact): Promise<void> {
  const { family, slots, auxiliary = [] } = artifact;
  const child = await ImporterChild.start(artifact, {
    heapMb: 128,
    log: (line) => process.stderr.write(`${family}: ${line}\n`),
  });
  await child.kill();
  const serves = JSON.stringify([child.served, child.auxiliary]);
  const declares = JSON.stringify([slots, auxiliary]);
  if (serves !== declares) {
    throw new Error(`${family}: serves ${serves}, its descriptors declare ${declares}`);
  }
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
  const artifact = await writeArtifact({
    family,
    entry: entryOf(importer),
    directory,
    name,
    slots: declared(slots),
    auxiliary: [...operations.keys()].sort(),
  });
  await checkServed(artifact);
  return artifact;
}

/**
 * Builds every family into `directory`, a few at a time, and writes the index
 * last. A native family nobody built is left out, and the host that asks for it
 * is told; `OPENCONDITIONS_NATIVE_IMPORTERS=required`, which image builds set,
 * makes that a failure instead.
 */
export async function buildImporters(directory: string): Promise<ArtifactIndex> {
  await rm(directory, { recursive: true, force: true });
  const queue = families();
  const required = process.env["OPENCONDITIONS_NATIVE_IMPORTERS"] === "required";
  const artifacts: ImporterArtifact[] = [];
  const work = async () => {
    for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
      const name = `${next.family.replace("/", "-")}.mjs`;
      const built = next.native
        ? await nativeArtifacts(next, directory)
        : [await buildFamily(next, directory, () => name)];
      if (built.length === 0) {
        if (required) throw new Error(`${next.family}: importers/build.sh has not built it`);
        process.stderr.write(`${next.family}: left out, importers/build.sh has not built it\n`);
      }
      artifacts.push(...built.map(({ path: _, ...artifact }) => artifact));
    }
  };
  await Promise.all([work(), work(), work(), work()]);
  artifacts.sort((a, b) => a.file.localeCompare(b.file));
  const confines = await placeConfines(directory);
  if (required && HOST_PLATFORM !== undefined && !confines.includes(HOST_PLATFORM)) {
    throw new Error("confine: importers/build.sh has not built it");
  }
  if (confines.length > 0 || artifacts.some(({ target }) => target === "native")) {
    await copyFile(join(NATIVE, NATIVE_NOTICES), join(directory, NATIVE_NOTICES));
  }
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
      const artifact = descriptor.native
        ? nativeArtifacts(descriptor, join(directory, "native")).then((built) => {
            const own = built.find((a) => a.target === "native" && a.platform === HOST_PLATFORM);
            if (own === undefined) throw nativeUnavailable(family);
            return own;
          })
        : buildFamily(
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
