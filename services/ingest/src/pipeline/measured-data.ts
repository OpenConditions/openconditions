import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { constants, createGunzip, createGzip } from "node:zlib";
import {
  type CatalogFeed,
  type CredentialValues,
  feedEndpoint,
  feedSecretValues,
  maxFeedBytes,
  NO_CREDENTIALS,
  type PayloadDigest,
  redactSecrets,
  redactUrl,
  resolveEndpointUrls,
  resolveFeedTemplate,
} from "@openconditions/ingest-framework";
import { type DecodeRequest, type DecodeResult, decode } from "../importers/decode.js";
import type { ImporterRunner } from "../importers/runner.js";
import { digestOnlyTee, type StreamTeeFactory } from "../raw/stream-tee.js";
import type { BodyStreamFactory } from "./body-stream.js";
import { withStreamRetry } from "./stream-retry.js";
import { throughTee } from "./teed-body.js";

/** The single URL a streamed feed reads: its main endpoint, resolved. */
function streamUrl(feed: CatalogFeed, credentials: CredentialValues): string {
  const urls = resolveEndpointUrls(feed, "main", credentials);
  const [firstUrl] = urls;
  if (urls.length === 1 && firstUrl !== undefined) return firstUrl;
  if (urls.length === 0) throw new Error(`feed ${feed.id} has no streamable url`);
  throw new Error(`feed ${feed.id} resolved to ${urls.length} urls; expected one`);
}

/** The main endpoint's request: its method, body and headers, their `${field}`s filled. */
function requestInit(feed: CatalogFeed, credentials: CredentialValues): RequestInit | undefined {
  const endpoint = feedEndpoint(feed, "main");
  const fill = (template: string) => resolveFeedTemplate(feed, template, credentials);
  const headers = endpoint.headers
    ? Object.fromEntries(Object.entries(endpoint.headers).map(([k, v]) => [k, fill(v)]))
    : undefined;
  if (endpoint.method !== "POST") return headers ? { headers } : undefined;
  return {
    method: "POST",
    ...(endpoint.body !== undefined ? { body: fill(endpoint.body) } : {}),
    ...(headers ? { headers } : {}),
  };
}

/** Ceiling on a streamed document's decoded bytes; matches the guard's byte cap. */
const MAX_DECODED_BYTES = maxFeedBytes();

/** The main endpoint's document, downloaded whole and held gzipped until it is read. */
export interface StreamedBody {
  /** The URL with credentials scrubbed: what the tee and the raw payload name. */
  url: string;
  /**
   * When the request that delivered it was made. A document is judged by the
   * clock it was fetched under, however long its poll then waits to parse it.
   */
  fetchedAt: string;
  /** The bytes it decodes to: what the parse gate goes by. */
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

/**
 * Downloads the document of a feed whose format streams it (NDW's traffic
 * speeds decode to 70 MB, 1 MB of it on the wire). It is held as the gzip it
 * arrived as, or gzipped on its way in, so the poll can wait for the parse
 * gate without a connection the publisher would drop, and its decoded size is
 * known by then. A transient mid-stream socket drop (NDW drops ~10% of these
 * downloads) is fetched again from scratch; anything else throws.
 */
export async function fetchStreamedBody(
  feed: CatalogFeed,
  open: BodyStreamFactory,
  now: () => string = () => new Date().toISOString(),
  credentials: CredentialValues = NO_CREDENTIALS,
): Promise<StreamedBody> {
  const url = streamUrl(feed, credentials);
  const init = requestInit(feed, credentials);
  const gzip = feedEndpoint(feed, "main").gzip ?? false;
  return withStreamRetry(async () => {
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
    const discard = async (chunks: AsyncIterable<Buffer>) => {
      for await (const _ of chunks);
    };
    const source = await open(url, init);
    // Decoding it here as well also finds a download that broke off, before anything waits for it.
    if (gzip) await pipeline(source, hold, createGunzip(), count, discard);
    else
      await pipeline(source, count, createGzip({ level: constants.Z_BEST_SPEED }), hold, discard);
    return {
      url: redactSecrets(redactUrl(url), feedSecretValues(feed, credentials)),
      fetchedAt,
      bytes,
      open: () => {
        const decoded = createGunzip();
        // Its errors reach the reader through the stream it reads.
        void pipeline(Readable.from(held), decoded).catch(() => {});
        return decoded;
      },
    };
  }, feed.id);
}

/**
 * Decodes a downloaded document with its slot's stream reader, so it is never
 * held decoded as a whole. Anything it cannot read throws, so the last good
 * publication stands.
 */
export async function streamFeed(
  runner: ImporterRunner,
  feed: CatalogFeed,
  body: StreamedBody,
  request: Pick<DecodeRequest, "facts" | "reference" | "signal">,
  teeFor: StreamTeeFactory = digestOnlyTee,
): Promise<{ decoded: DecodeResult; payload: PayloadDigest }> {
  const { result, payload } = await throughTee(
    await teeFor(body.url),
    async () => body.open(),
    false,
    (chunks) =>
      decode(runner, {
        ...request,
        feed,
        mode: "stream",
        facts: { ...request.facts, fetchedAt: body.fetchedAt },
        document: { body: chunks, gzip: false, url: body.url },
      }),
  );
  return { decoded: result, payload };
}
