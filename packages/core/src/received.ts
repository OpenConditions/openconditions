// How every reader of what holds now reads what peers sent beside this
// instance's own records: each list first gives this instance's, then the
// received ones, through the relations of `conditions.peer_*` that decide what
// of them holds and until when. A source is read from one origin, so a list
// never holds one source twice. History, series and rollups are this
// instance's own and never read these.
import type { QueryRunner } from "./query-runner.js";
import { binder } from "./record-filters.js";

type Rec = Record<string, unknown>;

/** The relation of the received records of a class that hold at `at` (a placeholder of a timestamptz). */
export const receivedRelation = {
  situation: (at: string) => `conditions.peer_situations(${at}::timestamptz)`,
  feature: (at: string) => `conditions.peer_features(${at}::timestamptz)`,
  offer: (at: string) => `conditions.peer_offers(${at}::timestamptz)`,
  observation: (at: string) => `conditions.peer_readings(${at}::timestamptz)`,
} as const;

/**
 * The WHERE clause that leaves out this instance's own current rows of the
 * table aliased `t` whose source is read from a peer. Applied before any
 * filter of the reader's, so no narrower question brings them back.
 */
export const ownOriginClause = (t: string): string =>
  `NOT conditions.source_is_received(${t}.source_id)`;

/** What a page's cursor starts with once it goes over received records. */
const RECEIVED = "received:";

/** A page's cursor, split into whose records it goes on in and the place among them. */
function splitCursor(cursor: string | undefined): {
  own: string | undefined;
  received: string | undefined;
} {
  return cursor?.startsWith(RECEIVED)
    ? { own: undefined, received: cursor.slice(RECEIVED.length) }
    : { own: cursor, received: undefined };
}

export interface Page<T> {
  rows: T[];
  /** The place after the last row; null when there is none. */
  next: string | null;
}

/**
 * One page over this instance's records and then the received ones: the
 * second part begins on the page the first ends on. `own` and `received` each
 * read one page of at most `limit` after a place among theirs.
 */
export async function pageOverBoth<T>(
  cursor: string | undefined,
  limit: number,
  own: (after: string | undefined, limit: number) => Promise<Page<T>>,
  received: (after: string | undefined, limit: number) => Promise<Page<T>>,
): Promise<Page<T>> {
  const at = splitCursor(cursor);
  const first = at.received === undefined ? await own(at.own, limit) : { rows: [], next: null };
  if (first.next !== null) return first;
  const room = limit - first.rows.length;
  if (room <= 0) {
    // A full page that ended the first part: whether anything follows is the next page's to find.
    const [more] = (await received(undefined, 1)).rows;
    return { rows: first.rows, next: more === undefined ? null : RECEIVED };
  }
  const second = await received(at.received || undefined, room);
  return {
    rows: [...first.rows, ...second.rows],
    next: second.next === null ? null : `${RECEIVED}${second.next}`,
  };
}

/** One received record by its id, as it holds at `at`; undefined when none does. */
export async function readReceivedRecord(
  db: QueryRunner,
  cls: "situation" | "feature" | "offer",
  id: string,
  at: Date,
): Promise<Rec | undefined> {
  const params: unknown[] = [];
  const p = binder(params);
  const [row] = await db.execute<{ record: Rec }[]>(
    `SELECT r.record FROM ${receivedRelation[cls](p(at.toISOString()))} r
      WHERE r.id = ${p(id)} ORDER BY r.ref LIMIT 1`,
    params,
  );
  return row?.record;
}
