import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import {
  type ArtifactIndex,
  artifactIndexSchema,
  CAPABILITIES,
  type ImporterArtifact,
  NATIVE_PLATFORMS,
  type NativePlatform,
  sha256Schema,
} from "@openconditions/importer-contract";

/** The index's name in the directory of the artifacts it lists. */
export const ARTIFACT_INDEX = "index.json";

/** An artifact as its index lists it, and where its file is. */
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

/** Throws unless the file holds exactly the bytes the index names. */
export async function verifyArtifact(artifact: InstalledArtifact): Promise<void> {
  let bytes: Buffer;
  try {
    bytes = await readFile(artifact.path);
  } catch {
    throw new Error(`the importer ${artifact.family} has no file ${artifact.file}`);
  }
  const digest = createHash("sha256").update(bytes).digest("hex");
  if (bytes.length !== artifact.bytes || digest !== sha256Schema.parse(artifact.digest)) {
    throw new Error(`the importer ${artifact.family} is not the bytes its index names`);
  }
}

/** The artifacts a build put in a directory, read again when their index changes. */
export function installedArtifacts(directory: string): ArtifactSource {
  const path = join(directory, ARTIFACT_INDEX);
  let held: { version: string; byFamily: ReadonlyMap<string, InstalledArtifact[]> } | undefined;

  const load = async () => {
    const { mtimeNs, size, ino } = await stat(path, { bigint: true });
    const version = `${ino}:${mtimeNs}:${size}`;
    if (held?.version === version) return held.byFamily;
    const index: ArtifactIndex = artifactIndexSchema.parse(
      JSON.parse(await readFile(path, "utf8")),
    );
    const byFamily = new Map<string, InstalledArtifact[]>();
    for (const artifact of index.artifacts) {
      const known = byFamily.get(artifact.family) ?? [];
      const rival = known.some(
        (other) =>
          other.target === "node" ||
          artifact.target === "node" ||
          other.platform === artifact.platform,
      );
      if (rival) throw new Error(`the importer index lists ${artifact.family} twice`);
      byFamily.set(artifact.family, [
        ...known,
        { ...artifact, path: join(directory, artifact.file) },
      ]);
    }
    held = { version, byFamily };
    return byFamily;
  };

  return {
    async current(family) {
      const built = (await load()).get(family);
      if (built === undefined) throw new Error(`no importer is installed for ${family}`);
      const artifact = built.find((a) => a.target === "node" || a.platform === HOST_PLATFORM);
      if (artifact === undefined) throw nativeUnavailable(family);
      const unsupported = artifact.capabilities.find((c) => !CAPABILITIES.includes(c));
      if (unsupported !== undefined) {
        throw new Error(`the importer ${family} needs ${unsupported}, which this host lacks`);
      }
      return artifact;
    },
  };
}
