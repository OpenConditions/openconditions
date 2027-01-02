import { abortable } from "./fetch-transport.js";
import { jsonOf } from "./values.js";

/** What an answer that only steers a request may take: a token, an error, a directory of links. */
export const SMALL_ANSWER_BYTES = 1024 * 1024;

/**
 * Reads a response's body of at most `limit` bytes. It throws and gives the
 * connection up as soon as more is declared or has come, so an answer never
 * takes more memory than its caller allows for it.
 */
export async function boundedBody(
  response: Response,
  limit: number = SMALL_ANSWER_BYTES,
  signal?: AbortSignal | null,
): Promise<Buffer<ArrayBuffer>> {
  const tooLarge = () => new Error(`the answer is larger than ${limit} bytes`);
  const reader = response.body?.getReader();
  if (reader === undefined) return Buffer.alloc(0);
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    if (Number(response.headers.get("content-length")) > limit) throw tooLarge();
    for (;;) {
      const { done, value } = await abortable(reader.read(), signal);
      if (done) break;
      size += value.length;
      if (size > limit) throw tooLarge();
      chunks.push(value);
    }
  } finally {
    // Cancellation must not hold the caller up for an uncooperative stream.
    void reader.cancel().catch(() => {});
  }
  return Buffer.concat(chunks);
}

/** {@link boundedBody} as JSON. */
export const boundedJson = async (response: Response, limit?: number): Promise<unknown> =>
  jsonOf(await boundedBody(response, limit), "the answer");
