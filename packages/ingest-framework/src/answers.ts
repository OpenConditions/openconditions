import { getPath } from "./layouts/row.js";
import type { FeedPayloads } from "./parse-output.js";
import { countSkipped, recordSkipped } from "./skips.js";
import { jsonOf } from "./values.js";

/**
 * Whether an answer was read. A publisher's list of nothing ends every record
 * of its feed. A sign-in page, a cut file and an error object list nothing
 * either, and must never pass for one. So each body a reader is handed has to
 * be accounted for: read down to the list its format holds there, be it empty,
 * or set aside on purpose. `defineImporter` refuses the result of a decode that
 * leaves one out, and the last good publication stands.
 */

/** The bodies of the decode under way that are accounted for. */
let accounted = new WeakSet<Buffer>();

/**
 * States that `body` was read whole and that what its format must hold was
 * found in it. The JSON helpers below say so themselves. A reader of another
 * encoding says it once it has checked the root, the header or the end mark.
 */
export function accountFor(body: Buffer | string): void {
  if (typeof body !== "string") accounted.add(body);
}

/**
 * Leaves out, on purpose, a body that cannot be read, and counts it as
 * malformed. It holds `details` of something another answer lists, whose loss ends no
 * record and no state. Or it is one of several that hold `records` of their own, and
 * then any record the poll lacks may be in it.
 */
export function setAside(
  sourceId: string,
  body: Buffer,
  holding: "details" | "records" = "details",
): void {
  if (holding === "records") recordSkipped(sourceId, "malformed");
  else countSkipped(sourceId, "malformed");
  accounted.add(body);
}

/** The list at `path` of a document, or the document itself. Throws where there is none. */
export function listAt(doc: unknown, what: string, path?: string): unknown[] {
  const list = path === undefined ? doc : getPath(doc, path);
  if (Array.isArray(list)) return list;
  throw new Error(path === undefined ? `${what} is no list` : `${what} holds no list at ${path}`);
}

/**
 * What a JSON answer must hold, as `find` takes it from the document. Throws
 * where the body is no JSON or `find` gives undefined.
 */
export function readAnswer<T>(
  body: Buffer | string,
  what: string,
  find: (doc: unknown) => T | undefined,
): T {
  const found = find(jsonOf(body, what));
  if (found === undefined) throw new Error(`${what} lacks what it must hold`);
  accountFor(body);
  return found;
}

/** The list a JSON answer holds, at `path` or as the answer itself, empty or not. */
export const readList = (body: Buffer | string, what: string, path?: string): unknown[] =>
  readAnswer(body, what, (doc) => listAt(doc, what, path));

/**
 * Accounts for a table whose header the reader has checked: `header` is how many
 * cells that has, `rows` the records after it, of which the last two count.
 * Throws where the text stops inside the last one. A table has no end mark, so
 * one cut at the end of a row is only a shorter one, which the host alone can
 * doubt. Rows may all be shorter than a header that ends in a delimiter.
 */
export function accountForTable(
  body: Buffer | string,
  text: string,
  header: number,
  rows: readonly (readonly unknown[])[],
): void {
  const whole = Math.min(header, rows.at(-2)?.length ?? header);
  const ended = () => /[\r\n]/.test(text.slice(text.trimEnd().length));
  if ((rows.at(-1)?.length ?? whole) < whole && !ended())
    throw new Error("the table was cut inside a row");
  accountFor(body);
}

/** Runs one decode and refuses its result where a body it was handed is not accounted for. */
export function accountedDecode<T>(slot: string, payloads: FeedPayloads, decode: () => T): T {
  accounted = new WeakSet();
  const result = decode();
  for (const [role, bodies] of Object.entries(payloads)) {
    const left = bodies.findIndex((body) => !accounted.has(body));
    if (left < 0) continue;
    throw new Error(
      `${slot}: the reader found no list in answer ${left + 1} of ${bodies.length} to ${role}, ` +
        "and did not say so",
    );
  }
  return result;
}
