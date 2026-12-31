import type { Readable } from "node:stream";
import { createGunzip } from "node:zlib";
import { maxFeedBytes, type PayloadDigest } from "@openconditions/ingest-framework";
import { ImporterError } from "../importers/child-process.js";
import type { StreamTee } from "../raw/stream-tee.js";

/** Ceiling on a streamed document's decoded bytes; matches the guard's byte cap. */
const MAX_DECODED_BYTES = maxFeedBytes();

/**
 * Hands a body to `read` as it arrives, through the tee that digests it and
 * may archive it. The tee keeps what passed when the whole body did and the
 * reader took all of it, even if it then made nothing of it; a body that broke
 * off, or that the reader refused on the way, is dropped. The body's own error
 * reaches the caller as it was, so a dropped connection can be told apart and
 * tried again.
 */
export async function throughTee<T>(
  { tee, finish }: StreamTee,
  open: () => Promise<Readable>,
  gzip: boolean,
  read: (chunks: AsyncIterable<Buffer>) => Promise<T>,
): Promise<{ result: T; payload: PayloadDigest }> {
  let source: Readable;
  try {
    source = await open();
  } catch (err) {
    await finish(false);
    throw err;
  }
  // `.pipe()` forwards no error: a drop in the middle of a download would
  // surface as an unhandled one and end the process.
  const decoded: Readable = gzip ? source.pipe(createGunzip()) : source;
  if (decoded !== source) source.on("error", (err) => decoded.destroy(err));
  decoded.on("error", (err) => tee.destroy(err));
  // The reader's process may still be starting when the body breaks off. The
  // error stays with the tee, and whoever comes to read it is told.
  tee.on("error", () => {});
  decoded.pipe(tee);
  let whole = false;
  const chunks = async function* (): AsyncGenerator<Buffer> {
    let bytes = 0;
    for await (const chunk of tee) {
      bytes += (chunk as Buffer).length;
      if (bytes > MAX_DECODED_BYTES) {
        throw new Error(`decoded stream exceeded ${MAX_DECODED_BYTES} bytes`);
      }
      yield chunk as Buffer;
    }
    whole = true;
  };
  try {
    const result = await read(chunks());
    return { result, payload: tee.digest() };
  } catch (err) {
    if (err instanceof ImporterError && err.stage === "input") whole = false;
    throw err;
  } finally {
    source.destroy();
    decoded.destroy();
    tee.destroy();
    await finish(whole);
  }
}
