import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import type { ReleaseManifest, SlotDescriptor } from "@openconditions/importer-contract";
import { artifactPath, parseRelease, releaseContents } from "@openconditions/importer-contract";
import { ordinarySlot } from "../../importers/ordinary.js";
import {
  AUXILIARY,
  auxiliaryMismatch,
  DOMAINS,
  SLOTS,
  slotMismatch,
} from "../../importers/registry.js";
import { type Bundle, readBundleFile } from "../../releases/bundle.js";
import { feedIdsOf, releaseCatalog } from "../../releases/catalog.js";
import { assertMatrix, type SupportedPin } from "../../releases/host.js";
import {
  assertContent,
  directoryRelease,
  HOST_SUPPORT,
  type Release,
  SUPPORTED_PINS,
  sha256,
} from "../../releases/release.js";
import { ExecutionCache } from "../../releases/store.js";
import type { AuxiliaryEntry, SlotEntry } from "../ledger/entry.js";

/** Only qualification can read an archive by a digest reviewed in Core. This confers no publisher trust on an installation. */
export async function pinDirectory(
  bundle: Bundle,
  pin: SupportedPin,
  directory: string,
): Promise<Release> {
  const bytes = bundle.targets.get(`releases/${pin.sequence}.json`);
  if (!bytes || sha256(bytes) !== pin.digest)
    throw new Error(`wrong archive for importer pin ${pin.sequence}`);
  const manifest = parseRelease(bytes, HOST_SUPPORT);
  if (manifest.sequence !== pin.sequence) throw new Error("pin sequence mismatch");
  const parts = new Map<string, Buffer>();
  for (const part of releaseContents(manifest)) {
    const content = bundle.content.get(part.digest);
    if (!content) throw new Error(`missing ${part.path} from pin`);
    assertContent(part.path, content, part);
    parts.set(part.path, content);
  }
  const cache = new ExecutionCache(directory);
  const read = async (path: string) => {
    const part = parts.get(path);
    if (!part) throw new Error(`no ${path} in pin`);
    return part;
  };
  return {
    bytes,
    manifest,
    digest: pin.digest,
    read,
    locate: async (artifact) => ({
      ...artifact,
      path: await cache.file(artifact, () => read(artifactPath(artifact))),
    }),
  };
}

/** Recompute the publisher's inventory from the actual delivered catalogue and snapshots. */
export async function checkCatalogue(release: Release) {
  const catalog = await releaseCatalog(release);
  if (!isDeepStrictEqual(release.manifest.feedIds, feedIdsOf(catalog)))
    throw new Error("the release lists different feed identities from its catalogue");
  return catalog;
}

/** Outside qualification the very same fixture suite runs against a contributor's checkout. */
export async function qualificationRelease(env: NodeJS.ProcessEnv): Promise<Release | undefined> {
  const built = env["OPENCONDITIONS_QUALIFY_RELEASE"];
  const sequence = env["OPENCONDITIONS_QUALIFY_PIN"];
  if (built === undefined && sequence === undefined) return undefined;
  if (built !== undefined) {
    if (!built || sequence !== undefined) throw new Error("name one release for qualification");
    const release = await directoryRelease(built);
    assertMatrix(release.manifest);
    for (const part of releaseContents(release.manifest)) await release.read(part.path);
    return release;
  }
  const pin = SUPPORTED_PINS.find((p) => String(p.sequence) === sequence);
  const base = env["RUNNER_TEMP"];
  if (!pin || !base) throw new Error(`unknown importer pin ${sequence}`);
  const bundle = await readBundleFile(join(base, `pin-${pin.sequence}.bundle`));
  return pinDirectory(bundle, pin, join(base, `cache-${pin.digest}`));
}

/** Require exact coverage against this release's hand-written ledger before projecting
 * the host registry onto it. A host may know more readers, or need an ordinary template. */
export function releaseInventory(
  manifest: ReleaseManifest,
  slots: Readonly<Record<string, SlotEntry>>,
  auxiliary: Readonly<Record<string, AuxiliaryEntry>>,
) {
  function check(keys: string[], expected: string[]) {
    const served = new Set(keys);
    const wanted = new Set(expected);
    for (const key of wanted) if (!served.has(key)) throw new Error(`missing reader for ${key}`);
    for (const key of served) if (!wanted.has(key)) throw new Error(`missing fixture for ${key}`);
  }
  check(
    manifest.artifacts.flatMap((artifact) => artifact.slots.map(({ slot }) => slot)),
    Object.keys(slots),
  );
  check(
    manifest.artifacts.flatMap((artifact) => artifact.auxiliary ?? []),
    Object.keys(auxiliary),
  );
  const supported = new Map<string, SlotDescriptor>();
  for (const key of Object.keys(slots)) {
    const mismatch = slotMismatch(manifest, key);
    if (mismatch) throw new Error(mismatch);
    const compiled = SLOTS.get(key);
    const declaration = manifest.ordinary.find(({ slot }) => slot === key);
    const descriptor =
      compiled ??
      (declaration && ordinarySlot(DOMAINS, key, declaration.products, manifest.slots[key]));
    if (!descriptor) throw new Error(`unknown slot ${key}`);
    supported.set(key, descriptor);
  }
  const operations = new Map([...AUXILIARY].filter(([, key]) => Object.hasOwn(auxiliary, key)));
  const mismatch = auxiliaryMismatch(manifest, Object.keys(auxiliary));
  if (mismatch) throw new Error(mismatch);
  if (operations.size !== Object.keys(auxiliary).length)
    throw new Error("unknown auxiliary operation");
  return { slots: supported, auxiliary: operations };
}

/** Fixture code is reviewed source from the release commit. Never load a test from a bundle. */
export async function qualificationLedger(
  release: Release | undefined,
  env: NodeJS.ProcessEnv,
): Promise<typeof import("../ledger/ledger.js")> {
  const root = env["OPENCONDITIONS_QUALIFY_FIXTURES"];
  if (!root) {
    if (env["OPENCONDITIONS_QUALIFY_PIN"] !== undefined)
      throw new Error("a pin needs its archived fixtures");
    return import("../ledger/ledger.js");
  }
  const revision = (await readFile(join(root, "revision"), "utf8")).trim();
  if (!release || revision !== release.manifest.provenance.commit)
    throw new Error("fixture revision differs from release provenance");
  const file = join(root, "services/ingest/src/__tests__/ledger/ledger.ts");
  return import(pathToFileURL(file).href);
}
