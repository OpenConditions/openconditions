import type { OpenAuxiliary } from "@openconditions/ingest-framework/importer";
import { expect } from "vitest";

/**
 * The items an auxiliary operation reads from a body, which are the same
 * however the body is split on its way: whole, and in chunks of one and of
 * seven bytes.
 */
export function readItems<T>(
  open: OpenAuxiliary,
  text: string,
  args: Record<string, string> = {},
): T[] {
  const body = Buffer.from(text);
  const [whole, ...split] = [body.length || 1, 1, 7].map((size) => {
    const reader = open(args);
    const items: object[] = [];
    for (let at = 0; at < body.length; at += size) {
      // A chunk is only the reader's until it returns.
      const chunk = Buffer.from(body.subarray(at, at + size));
      items.push(...reader.write(chunk));
      chunk.fill(0);
    }
    return [...items, ...reader.close()];
  });
  for (const items of split) expect(items).toEqual(whole);
  return whole as T[];
}
