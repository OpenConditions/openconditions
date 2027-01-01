import { createHash } from "node:crypto";
import type { FetchFn } from "./catalog/types.js";
import { digestPayload } from "./digest.js";
import type { FetchOptions, FetchResult, FetchState, ReceivedResponse } from "./fetch-types.js";
import { heldBuffer, holdPayload } from "./held.js";

/** The bounds of one generation, whatever its index says. */
const MAX_FILES = 10_000;
const MAX_GENERATION_BYTES = 96 * 1024 * 1024;

/** One file of a generation, as the host built its request from what the index lists. */
export interface ListedFile {
  url: string;
  size: number;
  md5: string;
  /** Everything the index says of it, by which two readings are told to be the same. */
  stated: Readonly<Record<string, string | number>>;
}

/** Has the reader list the files of an index. No child is held while they are fetched. */
export type ReadIndex = (index: Buffer, fetchedAt: string) => Promise<readonly ListedFile[]>;

/** Holds a listing to what the host allows: each file once, below the index's own directory, within the bounds. */
function checkListing(files: readonly ListedFile[], root: string): void {
  if (files.length === 0) throw new Error("generation: the index lists no file");
  if (files.length > MAX_FILES) throw new Error("generation: too many files");
  if (files.some(({ url }) => new URL(url).href !== url || !url.startsWith(root))) {
    throw new Error("generation: a file lies outside its index's directory");
  }
  if (new Set(files.map(({ url }) => url)).size !== files.length) {
    throw new Error("generation: a file is listed twice");
  }
  if (files.reduce((sum, { size }) => sum + size, 0) > MAX_GENERATION_BYTES) {
    throw new Error("generation: exceeds its byte budget");
  }
}

function checkFile(body: Buffer, { url, size, md5 }: ListedFile): void {
  if (body.length !== size || createHash("md5").update(body).digest("hex") !== md5) {
    throw new Error(`generation: size/digest mismatch: ${url}`);
  }
}

/**
 * Fetches an index, every file it lists and the index once more, which has to
 * list the same: files of two runs are never one set. The bodies are the index,
 * the files in the order it lists them, and the index again.
 *
 * Nothing is accepted before it is published. The files a failed pass verified
 * are kept apart, for the next one to use where the index still lists them, and
 * handed to `onHeldOver` so they are archived under the pass that received them.
 * A cancelled pass keeps none of its own, and without `state` none is kept.
 */
export async function fetchGeneration(
  indexUrl: string,
  fetcher: FetchFn,
  readIndex: ReadIndex,
  state: FetchState | undefined,
  signal: AbortSignal,
  { onHeldOver, cancelled }: Pick<FetchOptions, "onHeldOver"> & { cancelled: () => boolean },
): Promise<FetchResult> {
  const heldOver: ReceivedResponse[] = [];
  try {
    return await wholeGeneration(indexUrl, fetcher, readIndex, state, signal, heldOver);
  } catch (error) {
    if (cancelled()) {
      for (const { payload } of heldOver) state?.verifiedFiles?.delete(payload.url);
    } else if (heldOver.length > 0) await onHeldOver?.(heldOver);
    throw error;
  }
}

async function wholeGeneration(
  indexUrl: string,
  fetcher: FetchFn,
  readIndex: ReadIndex,
  state: FetchState | undefined,
  signal: AbortSignal,
  heldOver: ReceivedResponse[],
): Promise<FetchResult> {
  const keyOf = (url: string) => `generation\0${url}`;
  const staged: FetchState["conditional"] = new Map();
  const responses: Buffer[] = [];
  const payloads: ReturnType<typeof digestPayload>[] = [];
  const get = async (url: string, conditional: boolean) => {
    const cached = state?.conditional.get(keyOf(url));
    const headers = new Headers();
    if (conditional && cached?.etag) headers.set("If-None-Match", cached.etag);
    if (conditional && cached?.lastModified) headers.set("If-Modified-Since", cached.lastModified);
    const response = await fetcher(url, { headers, signal });
    if (response.status === 304) {
      if (!conditional || !cached?.body) throw new Error("generation: 304 without a held body");
      return heldBuffer(cached.body);
    }
    if (!response.ok) throw new Error(`generation: HTTP ${response.status}: ${url}`);
    const body = Buffer.from(await response.arrayBuffer());
    responses.push(body);
    payloads.push(digestPayload(url, body));
    if (conditional && state) {
      staged.set(keyOf(url), {
        body: await holdPayload(body),
        etag: response.headers.get("etag") ?? undefined,
        lastModified: response.headers.get("last-modified") ?? undefined,
      });
    }
    return body;
  };
  const list = async (index: Buffer) => {
    const files = await readIndex(index, new Date().toISOString());
    checkListing(files, indexUrl.slice(0, indexUrl.lastIndexOf("/") + 1));
    return files;
  };
  const listing = (files: readonly ListedFile[]) => JSON.stringify(files);

  const first = await get(indexUrl, false);
  const files = await list(first);
  if (state) state.verifiedFiles ??= new Map();
  const verified = state?.verifiedFiles;
  if (verified) {
    // An earlier generation's files can never complete this one.
    const listed = new Map(files.map((file) => [file.url, file.md5]));
    for (const [url, kept] of verified) if (listed.get(url) !== kept.md5) verified.delete(url);
  }
  const buffers = [first];
  const urls = [indexUrl];
  for (const file of files) {
    const { url, md5 } = file;
    const cached = state?.conditional.get(keyOf(url))?.body;
    let body: Buffer | undefined;
    if (cached) {
      const candidate = await heldBuffer(cached);
      if (
        candidate.length === file.size &&
        createHash("md5").update(candidate).digest("hex") === md5
      ) {
        body = candidate;
      }
    }
    const kept = verified?.get(url);
    if (body === undefined && kept?.md5 === md5) {
      body = await heldBuffer(kept.held.body);
      staged.set(keyOf(url), kept.held);
    }
    if (body !== undefined) checkFile(body, file);
    else {
      body = await get(url, true);
      checkFile(body, file);
      // A file kept after the pass has ended would never be archived.
      signal.throwIfAborted();
      const held = staged.get(keyOf(url));
      const payload = payloads.at(-1);
      if (verified && held?.body && payload) {
        verified.set(url, { md5, held: { ...held, body: held.body } });
        heldOver.push({ payload, body });
      }
    }
    buffers.push(body);
    urls.push(url);
  }
  const last = await get(indexUrl, false);
  if (listing(await list(last)) !== listing(files)) {
    throw new Error("generation: changed during acquisition");
  }
  buffers.push(last);
  urls.push(indexUrl);
  return {
    status: "fetched",
    bodyFreshness: responses.length === buffers.length ? "acquired" : "held",
    validatedAtNetwork: true,
    partitions: { succeeded: files.length, failed: 0, total: files.length },
    buffers,
    urls,
    payloads,
    responses,
    accept: () => {
      if (!state) return;
      const current = new Set(urls.map(keyOf));
      for (const key of state.conditional.keys()) {
        if (key.startsWith("generation\0") && !current.has(key)) state.conditional.delete(key);
      }
      for (const [key, value] of staged) state.conditional.set(key, value);
      verified?.clear();
    },
  };
}
