// How every reader of what holds now reads what peers sent beside this
// instance's own records: each list first gives this instance's, then the
// received ones, through the relations of `conditions.peer_*` that decide what
// of them holds and until when. A source is read from one origin, so a list
// never holds one source twice. History, series and rollups are this
// instance's own and never read these.
import { parseRecordId } from "@openconditions/model";
import type { QueryRunner } from "./query-runner.js";
import { binder, readExit, type Scope } from "./record-filters.js";
import { type GrantedUse, grantedUse, type ReceivedExit } from "./source-exits.js";

type Rec = Record<string, unknown>;

const relation =
  (name: string) =>
  (at: string, exit: ReceivedExit, use: GrantedUse = grantedUse(exit)) =>
    `conditions.${name}(${at}::timestamptz, '${use}', '${exit}')`;

/**
 * The relation of the received records of a class that hold at `at` (a
 * placeholder of a timestamptz) and were granted for `use`, by default the
 * {@link grantedUse} of the exit they take.
 */
export const receivedRelation = {
  any: relation("peer_records"),
  situation: relation("peer_situations"),
  feature: relation("peer_features"),
  offer: relation("peer_offers"),
  observation: relation("peer_readings"),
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

/** The highest id a series can have. */
const MAX_REF = 2n ** 63n - 1n;
const isRef = (value: string) => /^\d{1,19}$/.test(value) && BigInt(value) <= MAX_REF;
const isId = (value: string) => !value.includes("\0") && parseRecordId(value) !== null;

const isCursorOver =
  (isPlace: (value: string) => boolean) =>
  (cursor: string): boolean => {
    const { own, received } = splitCursor(cursor);
    return received === "" || isPlace(own ?? received ?? "");
  };

/** Whether `cursor` can be one a page of records was given out with. Anything else is not for the database to refuse. */
export const isRecordCursor = isCursorOver(isId);
/** The same of a page of latest readings. */
export const isReadingCursor = isCursorOver(isRef);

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
  scope: Scope = "operator",
): Promise<Rec | undefined> {
  const params: unknown[] = [];
  const p = binder(params);
  const [row] = await db.execute<{ record: Rec }[]>(
    `SELECT r.record FROM ${receivedRelation[cls](p(at.toISOString()), readExit(scope))} r
      WHERE r.id = ${p(id)} ORDER BY r.ref LIMIT 1`,
    params,
  );
  return row?.record;
}
