import { accountFor, jsonOf, listAt } from "@openconditions/ingest-framework/importer";

/**
 * What a reader's answer must hold, as `find` takes it from the document. Throws
 * where the body is no JSON or `find` gives undefined, so that no reader takes
 * such an answer for an empty one. A document already decoded is read as it is.
 */
export function answerOf<T>(
  input: unknown,
  what: string,
  find: (doc: unknown) => T | undefined,
): T {
  const body = typeof input === "string" || Buffer.isBuffer(input) ? input : undefined;
  const found = find(body === undefined ? input : jsonOf(body, what));
  if (found === undefined) throw new Error(`${what} lacks what it must hold`);
  if (body !== undefined) accountFor(body);
  return found;
}

/** The list an answer holds, at `path` or as the answer itself ({@link answerOf}). */
export const recordsOf = (input: unknown, what: string, path?: string): unknown[] =>
  answerOf(input, what, (doc) => listAt(doc, what, path));

/** A document for a reader that reports its own hard failure; undefined where it is no JSON. */
export function parseJson(input: string | Buffer): unknown {
  try {
    return JSON.parse(Buffer.isBuffer(input) ? input.toString("utf8") : input);
  } catch {
    return undefined;
  }
}

/** Preserve whitespace and numeric zero in IDs, provider codes and text fields. */
export function str(v: unknown): string | undefined {
  if (typeof v === "string") return v.length > 0 ? v : undefined;
  if (typeof v === "number") return String(v);
  return undefined;
}

export function num(raw: unknown): number | undefined {
  if (raw == null || raw === "") return undefined;
  const n = Number(raw);
  return Number.isFinite(n) ? n : undefined;
}
