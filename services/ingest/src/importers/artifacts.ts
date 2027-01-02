import { createHash } from "node:crypto";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type ImporterArtifact,
  NATIVE_PLATFORMS,
  type NativePlatform,
  type ReleaseManifest,
  sha256Schema,
} from "@openconditions/importer-contract";
import { withPlainFile } from "../releases/release.js";
import { auxiliaryMismatch } from "./registry.js";

/** An artifact as its release lists it, where its file is and, where it is of one, which release. */
export type InstalledArtifact = ImporterArtifact & { path: string; release?: string };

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

type NamedFile = { path: string; file: string; digest: string; bytes: number };

async function verified<T>(
  what: string,
  named: NamedFile,
  use: (bytes: Buffer, fd: number) => Promise<T>,
): Promise<T> {
  let read = false;
  try {
    return await withPlainFile(named.path, named.bytes, async (bytes, fd) => {
      read = true;
      const digest = createHash("sha256").update(bytes).digest("hex");
      if (bytes.length !== named.bytes || digest !== sha256Schema.parse(named.digest)) {
        throw new Error(`${what} is not the bytes it is listed by`);
      }
      return use(bytes, fd);
    });
  } catch (err) {
    if (read) throw err;
    throw new Error(`${what} has no file ${named.file}`, { cause: err });
  }
}

/** Throws unless the file `what` runs from holds exactly the bytes that are named for it. */
export function verifyFile(what: string, named: NamedFile): Promise<void> {
  return verified(what, named, async () => {});
}

export const verifyArtifact = (artifact: InstalledArtifact): Promise<void> =>
  verifyFile(`the importer ${artifact.family}`, artifact);

/**
 * Linux readers inherit the very descriptor we hashed, including through the launcher.
 * On development hosts without procfs, give Node a private read-only copy of those
 * bytes for the handshake. Neither path reopens the mutable cache name.
 */
export function withExecutable<T>(
  artifact: InstalledArtifact,
  launch: (path: string, fd?: number) => Promise<T>,
): Promise<T> {
  return verified(`the importer ${artifact.family}`, artifact, async (bytes, fd) => {
    if (process.platform === "linux") return launch("/proc/self/fd/3", fd);
    if (artifact.target !== "node") throw nativeUnavailable(artifact.family);
    const directory = await mkdtemp(join(await realpath(tmpdir()), "oc-reader-"));
    try {
      const path = join(directory, "reader.mjs");
      await writeFile(path, bytes, { flag: "wx", mode: 0o400 });
      return await launch(path);
    } finally {
      await rm(directory, { force: true, recursive: true });
    }
  });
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

/**
 * The artifacts of a release, each located when it is first asked for. One with
 * an auxiliary operation this service describes otherwise is none of them: what
 * such an operation reads belongs to no feed whose own check would refuse it.
 */
export function releaseArtifacts(release: {
  digest: string;
  manifest: Pick<ReleaseManifest, "sequence" | "artifacts" | "auxiliary">;
  locate(artifact: ImporterArtifact): Promise<InstalledArtifact>;
}): ArtifactSource {
  const located = new Map<string, Promise<InstalledArtifact>>();
  return {
    current: async (family) => {
      const artifact = artifactFor(release.manifest.artifacts, family);
      const mismatch = auxiliaryMismatch(release.manifest, artifact.auxiliary ?? []);
      if (mismatch !== undefined) throw new Error(mismatch);
      const known = located.get(artifact.digest);
      if (known !== undefined) return known;
      // One that failed is looked for again: what it lacked may have been repaired.
      const locating = release
        .locate(artifact)
        .then((found) => ({ ...found, release: release.digest }));
      located.set(artifact.digest, locating);
      locating.catch(() => located.delete(artifact.digest));
      return locating;
    },
  };
}
