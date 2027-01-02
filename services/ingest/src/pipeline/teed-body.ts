import type { Readable } from "node:stream";
import type { PayloadDigest } from "@openconditions/ingest-framework";
import { ImporterError } from "../importers/child-process.js";
import type { StreamTee } from "../raw/stream-tee.js";

/**
 * Hands a body to `read` through the tee that digests it and may archive it.
 * The tee keeps what passed when the whole body did and the reader took all of
 * it, even if it then made nothing of it; a body that broke off, or that the
 * reader refused on the way, is dropped. A result made of less than the whole
 * body is none: its digest would name bytes the reader never saw.
 */
export async function throughTee<T>(
  { tee, finish }: StreamTee,
  open: () => Promise<Readable>,
  read: (chunks: AsyncIterable<Buffer>) => Promise<T>,
): Promise<{ result: T; payload: PayloadDigest }> {
  let source: Readable;
  try {
    source = await open();
  } catch (err) {
    await finish(false);
    throw err;
  }
  // `.pipe()` forwards no error: one in the middle of the body would surface as
  // an unhandled one and end the process.
  source.on("error", (err) => tee.destroy(err));
  // The reader's process may still be starting when the body breaks off. The
  // error stays with the tee, and whoever comes to read it is told.
  tee.on("error", () => {});
  source.pipe(tee);
  let whole = false;
  const chunks = async function* (): AsyncGenerator<Buffer> {
    for await (const chunk of tee) yield chunk as Buffer;
    whole = true;
  };
  try {
    const result = await read(chunks());
    if (!whole) throw new Error("the document was answered for before it had come whole");
    return { result, payload: tee.digest() };
  } catch (err) {
    if (err instanceof ImporterError && err.stage === "input") whole = false;
    throw err;
  } finally {
    source.destroy();
    tee.destroy();
    await finish(whole);
  }
}
