import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { join } from "node:path";
import {
  artifactPath,
  CAPABILITIES,
  type HostSupport,
  PROTOCOL_VERSION,
  parseRelease,
  RELEASE_LIMITS,
  type ReleaseManifest,
  releaseContents,
} from "@openconditions/importer-contract";
import { MODEL_VERSION } from "@openconditions/model";
import type { InstalledArtifact } from "../importers/artifacts.js";

/** What this service can run and store. */
export const HOST_SUPPORT: HostSupport = {
  protocol: PROTOCOL_VERSION,
  capabilities: CAPABILITIES,
  model: MODEL_VERSION,
};

/** The manifest's name in a directory that holds a release. */
export const RELEASE_MANIFEST = "release.json";

/** What is vouched for of a release: by whom, and since it is so here. */
export type ReleaseVoucher =
  | { origin: "image" }
  | {
      origin: "publisher";
      /** The name its trusted root gives the publisher. */
      publisher: string;
    };

/** One importer release whose every part can be had, verified. */
export interface Release {
  /** The digest of the exact bytes of its manifest: what a release is known by. */
  digest: string;
  manifest: ReleaseManifest;
  /** Those bytes. */
  bytes: Buffer;
  /** One of its parts by its path; throws unless it is the bytes the manifest names. */
  read(path: string): Promise<Buffer>;
  /** Where an artifact's verified bytes lie as a file that can be run. */
  locate(artifact: ReleaseManifest["artifacts"][number]): Promise<InstalledArtifact>;
}

export const sha256 = (bytes: Uint8Array): string =>
  createHash("sha256").update(bytes).digest("hex");

/** Throws unless the bytes are the ones named. */
export function assertContent(
  what: string,
  bytes: Uint8Array,
  named: { digest: string; bytes: number },
): void {
  if (bytes.byteLength !== named.bytes || sha256(bytes) !== named.digest) {
    throw new Error(`${what} is not the bytes the release names`);
  }
}

/** Reads a regular file of at most `limit` bytes, never through a link. */
export async function readPlainFile(path: string, limit: number): Promise<Buffer> {
  const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const { size } = await file.stat().then((stat) => {
      if (!stat.isFile()) throw new Error(`${path} is no regular file`);
      return stat;
    });
    if (size > limit) throw new Error(`${path} is larger than ${limit} bytes`);
    return await file.readFile();
  } finally {
    await file.close();
  }
}

/** The listed part of a release at `path`; throws when it lists none there. */
export function contentAt(
  manifest: ReleaseManifest,
  path: string,
): { path: string; digest: string; bytes: number } {
  const content = releaseContents(manifest).find((entry) => entry.path === path);
  if (content === undefined) throw new Error(`the release has no ${path}`);
  return content;
}

/** The release a directory holds, as the image carries one. Its parts are checked when they are read. */
export async function directoryRelease(directory: string): Promise<Release> {
  const bytes = await readPlainFile(
    join(directory, RELEASE_MANIFEST),
    RELEASE_LIMITS.manifestBytes,
  );
  const manifest = parseRelease(bytes, HOST_SUPPORT);
  const read = async (path: string) => {
    const content = contentAt(manifest, path);
    const data = await readPlainFile(join(directory, path), content.bytes);
    assertContent(path, data, content);
    return data;
  };
  return {
    digest: sha256(bytes),
    manifest,
    bytes,
    read,
    locate: async (artifact) => {
      const path = artifactPath(artifact);
      await read(path);
      return { ...artifact, path: join(directory, path) };
    },
  };
}
