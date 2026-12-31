import { once } from "node:events";
import { createGunzip } from "node:zlib";

/**
 * Compressed bytes inflated at a time. Gzip expands at most about a thousand
 * times, so one step stays within a few megabytes whatever it is fed.
 */
const STEP_BYTES = 16 * 1024;

/**
 * Gunzips a chunked body as its reader takes it: the next chunk is only asked
 * for once the reader has had everything the last one held, so a reader that
 * stops early leaves nothing reading behind it. Throws on a body that breaks
 * off or is no gzip.
 */
export async function* inflated(chunks: AsyncIterable<Buffer>): AsyncGenerator<Buffer> {
  const gunzip = createGunzip();
  let ready: Buffer[] = [];
  let failed: Error | undefined;
  gunzip.on("data", (chunk: Buffer) => ready.push(chunk));
  gunzip.on("error", (err) => {
    failed = err;
  });
  const taken = (): Buffer[] => {
    if (failed !== undefined) throw failed;
    const out = ready;
    ready = [];
    return out;
  };
  try {
    for await (const chunk of chunks) {
      for (let at = 0; at < chunk.length; at += STEP_BYTES) {
        const step = chunk.subarray(at, at + STEP_BYTES);
        await new Promise<void>((resolve) => gunzip.write(step, () => resolve()));
        yield* taken();
      }
    }
    const ended = once(gunzip, "close");
    gunzip.end();
    await ended;
    yield* taken();
  } finally {
    gunzip.destroy();
  }
}
