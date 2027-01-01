import { createReadStream } from "node:fs";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGunzip, createGzip } from "node:zlib";
import {
  CHUNK_FRAME,
  CONTROL_FRAME,
  decodeJson,
  encodeJson,
  type Frame,
  FrameDecoder,
  frameHeader,
  MAX_CHUNK_BYTES,
  RELEASE_LIMITS,
  sha256Schema,
} from "@openconditions/importer-contract";
import { z } from "zod";

/** How a bundle is written down. */
const BUNDLE_FORMAT = "openconditions-importer-bundle/1";

/** The most trust metadata a bundle may carry, every old root included. */
const MAX_METADATA_BYTES = 16 * 1024 * 1024;

/**
 * What a bundle may hold, by name alone: signed metadata, the two kinds of
 * target that metadata lists, and release content by its digest. Nothing in it
 * names a place to put it, so there is no path to leave and no link to follow.
 */
const entryName = z.union([
  z.string().regex(/^metadata\/(?:[1-9]\d{0,8}\.root|timestamp|snapshot|targets)\.json$/),
  z.string().regex(/^targets\/(?:withdrawals|releases\/[1-9]\d{0,8})\.json$/),
  z.string().regex(/^content\/[0-9a-f]{64}$/),
]);

const headerSchema = z.strictObject({
  format: z.literal(BUNDLE_FORMAT),
  entries: z
    .array(z.strictObject({ name: entryName, bytes: z.int().positive() }))
    .max(RELEASE_LIMITS.contents + 1_000),
});

/**
 * Trust metadata, and mostly the release it speaks for, as one file: what is
 * published, downloaded and carried to a server that is offline. Metadata alone
 * brings a server the publisher's current decision without a release.
 */
export interface Bundle {
  /** Signed metadata by file name: `1.root.json`, `timestamp.json`, … */
  metadata: ReadonlyMap<string, Buffer>;
  /** Its targets by path: `withdrawals.json`, `releases/12.json`. */
  targets: ReadonlyMap<string, Buffer>;
  /** Release content by digest. That it has this digest is checked when it is used. */
  content: ReadonlyMap<string, Buffer>;
}

function entriesOf({ metadata, targets, content }: Bundle): [string, Buffer][] {
  const under = (directory: string, entries: ReadonlyMap<string, Buffer>) =>
    [...entries]
      .map(([name, bytes]) => [`${directory}/${name}`, bytes] as [string, Buffer])
      .sort(([a], [b]) => (a < b ? -1 : 1));
  return [
    ...under("metadata", metadata),
    ...under("targets", targets),
    ...under("content", content),
  ];
}

/** A bundle as the bytes of its file; equal bundles are equal bytes. */
export async function encodeBundle(bundle: Bundle): Promise<Buffer> {
  const entries = entriesOf(bundle);
  const header = encodeJson(
    headerSchema.parse({
      format: BUNDLE_FORMAT,
      entries: entries.map(([name, { length }]) => ({ name, bytes: length })),
    }),
  );
  function* frames() {
    yield frameHeader(CONTROL_FRAME, header.length);
    yield header;
    for (const [, bytes] of entries) {
      for (let at = 0; at < bytes.length; at += MAX_CHUNK_BYTES) {
        const chunk = bytes.subarray(at, at + MAX_CHUNK_BYTES);
        yield frameHeader(CHUNK_FRAME, chunk.length);
        yield chunk;
      }
    }
  }
  const written: Buffer[] = [];
  await pipeline(Readable.from(frames()), createGzip({ level: 9 }), async (chunks) => {
    for await (const chunk of chunks) written.push(chunk as Buffer);
  });
  return Buffer.concat(written);
}

/** Takes a bundle's frames in, each held to what its header announced. */
class BundleReader {
  readonly #entries: { name: string; bytes: Buffer; filled: number }[] = [];
  #started = false;
  #at = 0;

  take({ kind, payload }: Frame): void {
    if (!this.#started) {
      if (kind !== CONTROL_FRAME) throw new Error("it does not start with its contents");
      this.#open(payload);
      return;
    }
    if (kind !== CHUNK_FRAME) throw new Error("it lists its contents twice");
    const entry = this.#entries[this.#at];
    if (entry === undefined) throw new Error("it goes on after its last entry");
    if (entry.filled + payload.length > entry.bytes.length) {
      throw new Error(`${entry.name} is longer than it says`);
    }
    payload.copy(entry.bytes, entry.filled);
    entry.filled += payload.length;
    if (entry.filled === entry.bytes.length) this.#at += 1;
  }

  #open(payload: Buffer): void {
    const header = headerSchema.safeParse(decodeJson(payload));
    if (!header.success) {
      throw new Error(`its contents are malformed: ${header.error.issues[0]?.message}`);
    }
    const { entries } = header.data;
    if (new Set(entries.map(({ name }) => name)).size !== entries.length) {
      throw new Error("it lists an entry twice");
    }
    const sizeOf = (directory: string) =>
      entries
        .filter(({ name }) => name.startsWith(directory))
        .reduce((sum, { bytes }) => sum + bytes, 0);
    const large = entries.find(
      ({ name, bytes }) => name.startsWith("content/") && bytes > RELEASE_LIMITS.contentBytes,
    );
    if (
      large !== undefined ||
      sizeOf("content/") > RELEASE_LIMITS.totalBytes ||
      sizeOf("metadata/") > MAX_METADATA_BYTES ||
      sizeOf("targets/") > 2 * RELEASE_LIMITS.manifestBytes
    ) {
      throw new Error("it is larger than a release may be");
    }
    // Every size is known to be within bounds before any of it is allocated.
    for (const { name, bytes } of entries) {
      this.#entries.push({ name, bytes: Buffer.allocUnsafeSlow(bytes), filled: 0 });
    }
    this.#started = true;
  }

  end(): Bundle {
    if (!this.#started) throw new Error("it is empty");
    const missing = this.#entries[this.#at];
    if (missing !== undefined) throw new Error(`it ends before ${missing.name} does`);
    const under = (directory: string) =>
      new Map(
        this.#entries
          .filter(({ name }) => name.startsWith(directory))
          .map(({ name, bytes }) => [name.slice(directory.length), bytes]),
      );
    return {
      metadata: under("metadata/"),
      targets: under("targets/"),
      content: under("content/"),
    };
  }
}

/** The file of a bundle can be no larger than what it may hold. */
export const MAX_BUNDLE_BYTES =
  RELEASE_LIMITS.totalBytes + MAX_METADATA_BYTES + 4 * RELEASE_LIMITS.manifestBytes;

/**
 * Reads a bundle as it arrives. Throws on one that is truncated, goes on past
 * its end, holds more than it announced or more than a release may hold;
 * nothing of it is trusted yet.
 */
export async function decodeBundle(source: AsyncIterable<Uint8Array>): Promise<Bundle> {
  const decoder = new FrameDecoder();
  const reader = new BundleReader();
  let received = 0;
  const bounded = async function* (chunks: AsyncIterable<Uint8Array>) {
    for await (const chunk of chunks) {
      received += chunk.byteLength;
      if (received > MAX_BUNDLE_BYTES) throw new Error("it is larger than a release may be");
      yield chunk;
    }
  };
  let expanded = 0;
  try {
    await pipeline(source, bounded, createGunzip(), async (chunks) => {
      for await (const chunk of chunks) {
        expanded += (chunk as Buffer).length;
        if (expanded > MAX_BUNDLE_BYTES) throw new Error("it is larger than a release may be");
        for (const frame of decoder.push(chunk as Buffer)) reader.take(frame);
      }
    });
    decoder.end();
    return reader.end();
  } catch (err) {
    throw new Error(`this is no importer bundle: ${(err as Error).message}`);
  }
}

export const readBundleFile = (path: string): Promise<Bundle> =>
  decodeBundle(createReadStream(path));

/** Whether `name` can be the digest of release content. */
export const isDigest = (name: string): boolean => sha256Schema.safeParse(name).success;
