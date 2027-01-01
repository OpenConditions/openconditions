import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import {
  type ImporterArtifact,
  NATIVE_PLATFORMS,
  type NativePlatform,
  sha256Schema,
} from "@openconditions/importer-contract";

/** An artifact as its release lists it, and where its file is. */
export type InstalledArtifact = ImporterArtifact & { path: string };

/**
 * The platform whose native readers this host can run and contain; undefined
 * where there is none, as on a development Mac.
 */
export const HOST_PLATFORM: NativePlatform | undefined = NATIVE_PLATFORMS.find(
  (platform) => platform === `${process.platform}-${process.arch}-static`,
);

/** Why a family whose only reader is native cannot be decoded here. */
export function nativeUnavailable(family: string): Error {
  const host = `${process.platform}-${process.arch}`;
  return new Error(
    HOST_PLATFORM === undefined
      ? `the importer ${family} is native and unavailable here: a ${host} host cannot contain it`
      : `the importer ${family} is native and none is installed for ${HOST_PLATFORM}`,
  );
}

/**
 * Where a host finds the readers it may run. There is no other way to one: a
 * family without a verified artifact is not decoded.
 */
export interface ArtifactSource {
  /** The artifact installed for a family now; throws when there is none this host can run. */
  current(family: string): Promise<InstalledArtifact>;
}

/** Throws unless the file holds exactly the bytes its release names. */
export async function verifyArtifact(artifact: InstalledArtifact): Promise<void> {
  let bytes: Buffer;
  try {
    bytes = await readFile(artifact.path);
  } catch {
    throw new Error(`the importer ${artifact.family} has no file ${artifact.file}`);
  }
  const digest = createHash("sha256").update(bytes).digest("hex");
  if (bytes.length !== artifact.bytes || digest !== sha256Schema.parse(artifact.digest)) {
    throw new Error(`the importer ${artifact.family} is not the bytes its release names`);
  }
}

/** The artifact of a family this host would run, of those a release lists; throws when there is none. */
export function artifactFor(
  artifacts: readonly ImporterArtifact[],
  family: string,
): ImporterArtifact {
  const built = artifacts.filter((artifact) => artifact.family === family);
  if (built.length === 0) throw new Error(`no importer is installed for ${family}`);
  const own = built.find((a) => a.target === "node" || a.platform === HOST_PLATFORM);
  if (own === undefined) throw nativeUnavailable(family);
  return own;
}

/** The artifacts of a release, each located when it is first asked for. */
export function releaseArtifacts(release: {
  manifest: { artifacts: readonly ImporterArtifact[] };
  locate(artifact: ImporterArtifact): Promise<InstalledArtifact>;
}): ArtifactSource {
  const located = new Map<string, Promise<InstalledArtifact>>();
  return {
    current: async (family) => {
      const artifact = artifactFor(release.manifest.artifacts, family);
      const known = located.get(artifact.digest);
      if (known !== undefined) return known;
      // One that failed is looked for again: what it lacked may have been repaired.
      const locating = release.locate(artifact);
      located.set(artifact.digest, locating);
      locating.catch(() => located.delete(artifact.digest));
      return locating;
    },
  };
}
