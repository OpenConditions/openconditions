import type { AcquisitionPort, PortAnswer, PortRequest } from "./acquisition-port.js";
import type { generationAnswers } from "./answer-stores.js";
import type { FetchOptions, FetchResult } from "./fetch-types.js";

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

const INDEX = { operation: "index", arguments: {}, descriptor: {} } as const;
const fileRequest = ({ url, size, md5 }: ListedFile): PortRequest => ({
  operation: "file",
  arguments: { size, md5 },
  descriptor: {},
  url,
});

/**
 * Fetches an index, every file it lists and the index once more, which has to
 * list the same: files of two runs are never one set. The bodies are the index,
 * the files in the order it lists them, and the index again.
 *
 * Nothing is accepted before it is published. The files a failed pass verified
 * are kept apart, for the next one to use where the index still lists them, and
 * handed to `onHeldOver` so they are archived under the pass that received them.
 * A cancelled pass keeps none of its own, and without a store none is kept.
 */
export async function fetchGeneration(
  indexUrl: string,
  readIndex: ReadIndex,
  port: AcquisitionPort,
  store: ReturnType<typeof generationAnswers> | undefined,
  signal: AbortSignal,
  { onHeldOver, cancelled }: Pick<FetchOptions, "onHeldOver"> & { cancelled: () => boolean },
): Promise<FetchResult> {
  /** The files this pass received and verified. */
  const received: PortAnswer[] = [];
  const list = async () => {
    const { body } = await port.perform({ ...INDEX, url: indexUrl });
    if (body === undefined) throw new Error("generation: the index has no body");
    const files = await readIndex(body, new Date().toISOString());
    checkListing(files, indexUrl.slice(0, indexUrl.lastIndexOf("/") + 1));
    return files;
  };
  try {
    const files = await list();
    store?.begin(files.map(fileRequest));
    for (const request of files.map(fileRequest)) {
      const answer = await port.perform(request);
      // A file kept after the pass has ended would never be archived.
      signal.throwIfAborted();
      // Its digest says that it is whole.
      await port.settle([{ request, read: { receipt: 0 } }]);
      if (answer.changed) received.push(answer);
    }
    if (JSON.stringify(await list()) !== JSON.stringify(files)) {
      throw new Error("generation: changed during acquisition");
    }
    const { answers } = port;
    const fresh = answers.filter(({ changed }) => changed);
    const urls = answers.map(({ request }) => request.url);
    return {
      status: "fetched",
      bodyFreshness: fresh.length === answers.length ? "acquired" : "held",
      validatedAtNetwork: true,
      partitions: { succeeded: files.length, failed: 0, total: files.length },
      buffers: answers.map(bodyOf),
      urls,
      payloads: fresh.map((answer) => port.payloadOf(answer)),
      responses: fresh.map(bodyOf),
      accept: () => store?.accept(urls),
    };
  } catch (error) {
    if (cancelled()) store?.forget(received.map(({ request }) => request));
    else if (store && received.length > 0) {
      await onHeldOver?.(
        received.map((answer) => ({ payload: port.payloadOf(answer), body: bodyOf(answer) })),
      );
    }
    throw error;
  }
}

const bodyOf = ({ body }: PortAnswer): Buffer => body ?? Buffer.alloc(0);
