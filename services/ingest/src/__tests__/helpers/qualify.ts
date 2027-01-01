import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { artifactPath, parseRelease, releaseContents } from "@openconditions/importer-contract";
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
    return release;
  }
  const pin = SUPPORTED_PINS.find((p) => String(p.sequence) === sequence);
  const base = env["RUNNER_TEMP"];
  if (!pin || !base) throw new Error(`unknown importer pin ${sequence}`);
  const bundle = await readBundleFile(join(base, `pin-${pin.sequence}.bundle`));
  return pinDirectory(bundle, pin, join(base, `cache-${pin.digest}`));
}
