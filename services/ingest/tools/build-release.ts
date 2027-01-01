import { createHash } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  utimes,
  writeFile,
} from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  auxiliaryAgreement,
  CAPABILITIES,
  PROTOCOL_VERSION,
  parseRelease,
  RELEASE_FORMAT,
  type ReleaseFile,
  type ReleaseManifest,
  slotAgreement,
} from "@openconditions/importer-contract";
import { MODEL_VERSION } from "@openconditions/model";
import { version as esbuildVersion } from "esbuild";
import { INGEST_DOMAINS, loadCheckoutCatalog } from "../src/domains.js";
import { ordinaryDeclarations } from "../src/importers/ordinary.js";
import { AUXILIARY, SLOTS } from "../src/importers/registry.js";
import { feedIdsOf } from "../src/releases/catalog.js";
import { assertMatrix } from "../src/releases/host.js";
import { HOST_SUPPORT, RELEASE_MANIFEST } from "../src/releases/release.js";
import { buildImporters } from "./build-importers.js";

/**
 * Builds an importer release into a directory: the readers, the catalogue,
 * what its registries resolved to and the licences, with the manifest that
 * names them all. The image carries that directory as it is, and a publisher
 * signs its manifest, so both are the same bytes. They depend on the sources,
 * the lockfile and the pinned tools alone.
 */

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const REPOSITORY = "https://github.com/OpenConditions/openconditions";
/** The release's place in its own sequence, and what it no longer has. */
const DECLARED = join(ROOT, "services/ingest/importer-release.json");

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

/** The catalogue as its authors write it, by path below `feeds/`. */
async function catalogueFiles(): Promise<Map<string, Buffer>> {
  const feeds = join(ROOT, "feeds");
  const files = new Map<string, Buffer>();
  for (const { id } of INGEST_DOMAINS) {
    const names = await readdir(join(feeds, id)).catch(() => []);
    for (const name of names.filter((n) => n.endsWith(".jsonc"))) {
      files.set(`feeds/${id}/${name}`, await readFile(join(feeds, id, name)));
    }
  }
  files.set("feeds/credentials.jsonc", await readFile(join(feeds, "credentials.jsonc")));
  return files;
}

/** What each catalogue registry resolved to when it was last reviewed. */
const resolverSnapshots = (): Map<string, Buffer> =>
  new Map(
    INGEST_DOMAINS.flatMap(({ resolvers = [] }) =>
      resolvers.map(({ id, snapshot }) => [
        `snapshots/${id}.json`,
        Buffer.from(`${JSON.stringify(snapshot)}\n`),
      ]),
    ),
  );

async function provenance(): Promise<ReleaseManifest["provenance"]> {
  const commit = process.env["OPENCONDITIONS_SOURCE_COMMIT"]?.trim();
  const toolchain = await readFile(join(ROOT, "importers/rust-toolchain.toml"), "utf8");
  const rust = /^channel = "([^"]+)"$/m.exec(toolchain)?.[1];
  if (rust === undefined) throw new Error("importers/rust-toolchain.toml pins no channel");
  return {
    repository: REPOSITORY,
    commit: commit ? commit : null,
    lockfile: sha256(await readFile(join(ROOT, "pnpm-lock.yaml"))),
    toolchain: { esbuild: esbuildVersion, rust },
  };
}

/**
 * Builds the release, replacing what an earlier build left of one, and
 * returns its manifest as read back from the bytes it wrote.
 */
export async function buildRelease(
  directory: string,
): Promise<{ digest: string; manifest: ReleaseManifest }> {
  for (const part of ["importers", "feeds", "snapshots", "notices", RELEASE_MANIFEST]) {
    await rm(join(directory, part), { recursive: true, force: true });
  }
  const { artifacts, notices } = await buildImporters(join(directory, "importers"));
  const files: ReleaseFile[] = [];
  const add = async (use: ReleaseFile["use"], contents: ReadonlyMap<string, Buffer>) => {
    for (const [path, bytes] of contents) {
      await mkdir(dirname(join(directory, path)), { recursive: true });
      await writeFile(join(directory, path), bytes);
      files.push({ path, use, digest: sha256(bytes), bytes: bytes.length });
    }
  };
  await add("catalogue", await catalogueFiles());
  await add("resolver-snapshot", resolverSnapshots());
  await add("notice", new Map([...notices].map(([name, text]) => [`notices/${name}`, text])));
  files.sort((a, b) => (a.path < b.path ? -1 : 1));

  const served = [...new Set(artifacts.flatMap(({ slots }) => slots.map(({ slot }) => slot)))];
  const needed = new Set(artifacts.flatMap(({ capabilities }) => capabilities));
  const manifest = {
    format: RELEASE_FORMAT,
    ...(JSON.parse(await readFile(DECLARED, "utf8")) as Pick<
      ReleaseManifest,
      "sequence" | "retirements" | "testedHosts"
    >),
    protocol: PROTOCOL_VERSION,
    capabilities: CAPABILITIES.filter((capability) => needed.has(capability)),
    model: MODEL_VERSION,
    artifacts,
    files,
    feedIds: feedIdsOf(loadCheckoutCatalog()),
    ordinary: ordinaryDeclarations(artifacts, SLOTS),
    slots: Object.fromEntries(
      served.sort().map((key) => {
        const slot = SLOTS.get(key);
        if (slot === undefined) throw new Error(`no domain describes the slot ${key}`);
        return [key, slotAgreement(slot)];
      }),
    ),
    auxiliary: Object.fromEntries(
      [...AUXILIARY]
        .map(([operation, key]) => [key, auxiliaryAgreement(operation)] as const)
        .sort(([a], [b]) => (a < b ? -1 : 1)),
    ),
    provenance: await provenance(),
  };
  const bytes = Buffer.from(`${JSON.stringify(manifest, null, 1)}\n`);
  const read = parseRelease(bytes, HOST_SUPPORT);
  assertMatrix(read);
  await writeFile(join(directory, RELEASE_MANIFEST), bytes);
  return { digest: sha256(bytes), manifest: read };
}

/** Where a checkout keeps the releases it built for itself, each under its digest. */
const BUILT = join(ROOT, "node_modules/.cache/openconditions-release");
const KEPT_MS = 86_400_000;

/**
 * The release of the working tree as it is now, for a service or a command run
 * from a checkout. Several may build one at once, so each builds aside and puts
 * the whole in place: what is there under a digest never changes, and nobody
 * reads one that is half written. Those unused for a day go.
 *
 * @public `importers/installed.ts` loads it by name, which an image never does.
 */
export async function checkoutRelease(): Promise<string> {
  await mkdir(BUILT, { recursive: true });
  const aside = await mkdtemp(join(BUILT, ".building-"));
  try {
    const { digest } = await buildRelease(aside);
    const directory = join(BUILT, digest);
    await rename(aside, directory).catch(async (err: NodeJS.ErrnoException) => {
      // Another one built the same first.
      if (err.code !== "ENOTEMPTY" && err.code !== "EEXIST") throw err;
    });
    const now = new Date();
    await utimes(directory, now, now);
    for (const name of await readdir(BUILT)) {
      const other = join(BUILT, name);
      const used = await stat(other).then(
        ({ mtimeMs }) => mtimeMs,
        () => now.getTime(),
      );
      if (now.getTime() - used > KEPT_MS) await rm(other, { recursive: true, force: true });
    }
    return directory;
  } finally {
    await rm(aside, { recursive: true, force: true });
  }
}
