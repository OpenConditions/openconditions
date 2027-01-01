import type { Page } from "./received.js";

/**
 * The most rows one request looks through for matches that no index finds. It
 * bounds the work of a request, whatever its filters and however large the table.
 */
export const MOST_EXAMINED = 20_000;

/**
 * One page of at most `limit` rows of a list ordered by `keyOf`, whose filters
 * an index serves only in part. It looks at no more than {@link MOST_EXAMINED}
 * rows after the cursor. A page that stops there is short or empty, and its
 * `next` is the last row looked at, so reading on misses nothing.
 *
 * `matches` reads up to `limit + 1` matching rows among the next `most` rows,
 * and `lastOf` the key of the last of those `most`, undefined when fewer are
 * left. A few pages' worth of rows is tried first: that fills an ordinary page,
 * and PostgreSQL plans it as the short read it is. `lookup` can then answer
 * the whole page from an index, where the matches turn out to be few.
 */
export async function boundedPage<R>(
  limit: number,
  read: {
    matches: (most: number) => Promise<R[]>;
    lastOf: (most: number) => Promise<string | undefined>;
    lookup?: () => Promise<R[] | undefined>;
    keyOf: (row: R) => string;
  },
): Promise<Page<R>> {
  const pageOf = (rows: R[], end: string | null): Page<R> => {
    const page = rows.slice(0, limit);
    const last = page.at(-1);
    return {
      rows: page,
      next: rows.length > limit && last !== undefined ? read.keyOf(last) : end,
    };
  };
  const few = Math.min(4 * (limit + 1), MOST_EXAMINED);
  for (const most of few < MOST_EXAMINED ? [few, MOST_EXAMINED] : [MOST_EXAMINED]) {
    const rows = await read.matches(most);
    if (rows.length > limit) return pageOf(rows, null);
    const end = await read.lastOf(most);
    if (end === undefined) return pageOf(rows, null);
    if (most === MOST_EXAMINED) return pageOf(rows, end);
    const found = await read.lookup?.();
    if (found !== undefined) return pageOf(found, null);
  }
  throw new Error("unreachable: the last walk always ends the page");
}
