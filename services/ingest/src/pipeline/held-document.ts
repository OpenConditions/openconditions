import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { constants, createGunzip, createGzip } from "node:zlib";
import { maxFeedBytes, type PayloadDigest } from "@openconditions/ingest-framework";
import { type DecodeRequest, type DecodeResult, decode } from "../importers/decode.js";
import type { ImporterRunner } from "../importers/runner.js";
import type { StreamTeeFactory } from "../raw/stream-tee.js";
import type { BodyStreamFactory } from "./body-stream.js";
import { withStreamRetry } from "./stream-retry.js";
import { throughTee } from "./teed-body.js";

/** Ceiling on a document's decoded bytes; matches the guard's byte cap. */
const MAX_DECODED_BYTES = maxFeedBytes();

/** A document downloaded whole and held gzipped until it is read as a stream. */
export interface HeldDocument {
  /** The URL with credentials scrubbed: what the tee and the raw payload name. */
  url: string;
  /**
   * When the request that delivered it was made. A document is judged by the
   * clock it was fetched under, however long it then waits for its decode.
   */
  fetchedAt: string;
  /** The bytes it decodes to: what the lane of its decode goes by. */
  bytes: number;
  /** Opens the decoded document. */
  open(): Readable;
}

/** Counts the bytes that pass through, up to the ceiling. */
function counting(count: (bytes: number) => void) {
  let total = 0;
  return async function* (chunks: AsyncIterable<Buffer>) {
    for await (const chunk of chunks) {
      total += chunk.length;
      if (total > MAX_DECODED_BYTES)
        throw new Error(`decoded stream exceeded ${MAX_DECODED_BYTES} bytes`);
      count(total);
      yield chunk;
    }
  };
}

const discard = async (chunks: AsyncIterable<Buffer>) => {
  for await (const _ of chunks);
};

/**
 * Downloads a document too large to hold decoded (NDW's site table decodes to
 * 362 MB). It is held as the gzip it arrived as, or gzipped on its way in, so
 * its decode waits for a reader without a connection the publisher would drop,
 * keeps none from other work while bytes trickle in, and is sized by what it
 * decodes to. A transient drop on the way (NDW drops about 10% of these
 * downloads) is fetched again from scratch; anything else throws.
 */
export async function downloadDocument(request: {
  url: string;
  init?: RequestInit | undefined;
  gzip: boolean;
  /** The URL with credentials scrubbed. */
  label: string;
  /** Names the download in the log. */
  name: string;
  open: BodyStreamFactory;
  now: () => string;
  signal?: AbortSignal | undefined;
}): Promise<HeldDocument> {
  const { url, gzip, label, name, open, now, signal } = request;
  const init = signal ? { ...request.init, signal } : request.init;
  const download = async () => {
    const fetchedAt = now();
    const held: Buffer[] = [];
    let bytes = 0;
    const hold = async function* (chunks: AsyncIterable<Buffer>) {
      for await (const chunk of chunks) {
        held.push(chunk);
        yield chunk;
      }
    };
    const count = counting((total) => {
      bytes = total;
    });
    const source = await open(url, init);
    // Decoding it here as well also finds a download that broke off, before anything waits for it.
    if (gzip) await pipeline(source, hold, createGunzip(), count, discard);
    else
      await pipeline(source, count, createGzip({ level: constants.Z_BEST_SPEED }), hold, discard);
    return {
      url: label,
      fetchedAt,
      bytes,
      open: () => {
        const decoded = createGunzip();
        // Its errors reach the reader through the stream it reads.
        void pipeline(Readable.from(held), decoded).catch(() => {});
        return decoded;
      },
    };
  };
  return withStreamRetry(download, name, { signal });
}

/**
 * Decodes a held document as a stream, so that nothing holds it decoded as a
 * whole. The tee digests it on its way, and may archive it.
 */
export async function readDocument(
  runner: ImporterRunner,
  document: HeldDocument,
  request: Omit<DecodeRequest, "document" | "payloads">,
  teeFor: StreamTeeFactory,
): Promise<{ decoded: DecodeResult; payload: PayloadDigest }> {
  const { url, bytes } = document;
  const { result, payload } = await throughTee(
    await teeFor(url),
    async () => document.open(),
    (body) => decode(runner, { ...request, document: { body, bytes, gzip: false, url } }),
  );
  return { decoded: result, payload };
}
