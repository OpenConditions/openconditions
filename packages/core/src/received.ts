// How every reader of what holds now reads what peers sent beside this
// instance's own records: each list first gives this instance's, then the
// received ones, through the relations of `conditions.peer_*` that decide what
// of them holds and until when. A source is read from one origin, so a list
// never holds one source twice. History, series and rollups are this
// instance's own and never read these.
import { parseRecordId } from "@openconditions/model";
import { boundedPage } from "./bounded-page.js";
import type { QueryRunner } from "./query-runner.js";
import { binder, inBox, readExit, type Scope } from "./record-filters.js";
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
  /** The grants themselves that these rest on. */
  grants: relation("peer_grants_in_force"),
} as const;

/**
 * The WHERE clause that leaves out this instance's own current rows of the
 * table aliased `t` whose source is read from a peer. Applied before any
 * filter of the reader's, so no narrower question brings them back.
 */
export const ownOriginClause = (t: string): string =>
  `NOT conditions.source_is_received(${t}.source_id)`;

/**
 * One page of the received features or offers in a box. What finds them is the
 * spatial index or, in a large box, the order of their ids. Whether a record holds
 * costs far more than finding it, so no more of them are asked than fill the page.
 * `clauses` are those of the relation aliased `t`, the box and the cursor not among
 * them, and `params` what `p` has bound for them.
 */
export function receivedBoxPage(
  db: QueryRunner,
  cls: "feature" | "offer",
  t: string,
  q: {
    relation: string;
    bbox: readonly [number, number, number, number];
    cursor: string | undefined;
    limit: number;
    clauses: readonly string[];
    params: unknown[];
  },
): Promise<Page<Rec>> {
  const foundBy = (p: (value: unknown) => string, columns: string) =>
    `SELECT ${columns} FROM conditions.peer_record near
      WHERE near.class = '${cls}' AND ${inBox("near.reach", q.bbox, p)}
        ${q.cursor === undefined ? "" : `AND near.record_id > ${p(q.cursor)}`}
      ORDER BY near.record_id`;
  const found = foundBy(binder(q.params), "near.ref, near.record_id");
  const alone: unknown[] = [];
  const last = foundBy(binder(alone), "near.record_id");
  return boundedPage<{ id: string; record: Rec }>(q.limit, {
    // One record can be held in several forms, which share its id.
    matches: (most) =>
      db.execute(
        `SELECT ${t}.id, ${t}.record FROM (${found} FETCH FIRST ${most} ROWS WITH TIES) near
           JOIN ${q.relation} ${t} ON ${t}.ref = near.ref
          WHERE ${q.clauses.join(" AND ")}
          ORDER BY near.record_id LIMIT ${q.limit + 1}`,
        q.params,
      ),
    lastOf: async (most) => {
      const [row] = await db.execute<{ record_id: string }[]>(
        `${last} OFFSET ${most - 1} LIMIT 1`,
        alone,
      );
      return row?.record_id;
    },
    keyOf: (row) => row.id,
  }).then(({ rows, next }) => ({ rows: rows.map((row) => row.record), next }));
}

/** What a page's cursor starts with once it goes over received records. */
const RECEIVED = "received:";

/**
 * What the cursor of a read that lists closures first starts with, before
 * {@link RECEIVED}: whether it goes on among them or among the rest.
 */
const CLOSURES = "closures:";
const OTHERS = "others:";

/** Whether `cursor` was given out by a read that lists closures first. */
export const isClosuresFirstCursor = (cursor: string): boolean =>
  cursor.startsWith(CLOSURES) || cursor.startsWith(OTHERS);

/** The id a cursor over records goes on after; empty where it only names the part to begin. */
export const placeInCursor = (cursor: string): string =>
  [CLOSURES, OTHERS, RECEIVED].reduce(
    (place, mark) => (place.startsWith(mark) ? place.slice(mark.length) : place),
    cursor,
  );

/** The highest id a series can have. */
const MAX_REF = 2n ** 63n - 1n;
const isRef = (value: string) => /^\d{1,19}$/.test(value) && BigInt(value) <= MAX_REF;
const isId = (value: string) => !value.includes("\0") && parseRecordId(value) !== null;

const isCursorOver =
  (isPlace: (value: string) => boolean) =>
  (cursor: string): boolean => {
    const place = cursor.startsWith(RECEIVED) ? cursor.slice(RECEIVED.length) : cursor;
    return (place === "" && place !== cursor) || isPlace(place);
  };

/** Whether `cursor` can be one a page of records was given out with. Anything else is not for the database to refuse. */
export const isRecordCursor = isCursorOver(isId);
/** The same of a page of situations, which can list closures first. */
export const isSituationCursor = (cursor: string): boolean => {
  const mark = [CLOSURES, OTHERS].find((start) => cursor.startsWith(start));
  if (mark === undefined) return isRecordCursor(cursor);
  const place = cursor.slice(mark.length);
  return place === "" || isRecordCursor(place);
};
/** The same of a page of latest readings. */
export const isReadingCursor = isCursorOver(isRef);

export interface Page<T> {
  rows: T[];
  /** The place after the last row; null when there is none. */
  next: string | null;
}

/** Reads one page of at most `limit` records after a place among them. */
type ReadPart<T> = (after: string | undefined, limit: number) => Promise<Page<T>>;

/**
 * One page over parts read one after the other, each beginning on the page the
 * one before it ends on. A cursor is the mark of its part with the place in it.
 */
async function pageOverParts<T>(
  cursor: string | undefined,
  limit: number,
  parts: readonly { mark: string; read: ReadPart<T> }[],
): Promise<Page<T>> {
  // One mark can begin with another's, so the longest is the cursor's own.
  const [begun] = parts
    .filter(({ mark }) => cursor?.startsWith(mark))
    .sort((a, b) => b.mark.length - a.mark.length);
  let after = cursor?.slice(begun?.mark.length) || undefined;
  const rows: T[] = [];
  for (const { mark, read } of parts.slice(begun ? parts.indexOf(begun) : 0)) {
    const room = limit - rows.length;
    if (room <= 0) {
      // A full page that ended a part: whether anything follows is the next page's to find.
      if ((await read(undefined, 1)).rows.length > 0) return { rows, next: mark };
      continue;
    }
    const page = await read(after, room);
    after = undefined;
    rows.push(...page.rows);
    if (page.next !== null) return { rows, next: `${mark}${page.next}` };
  }
  return { rows, next: null };
}

/** One page over this instance's records and then the received ones. */
export const pageOverBoth = <T>(
  cursor: string | undefined,
  limit: number,
  own: ReadPart<T>,
  received: ReadPart<T>,
): Promise<Page<T>> =>
  pageOverParts(cursor, limit, [
    { mark: "", read: own },
    { mark: RECEIVED, read: received },
  ]);

/**
 * One page over the records that close a road, this instance's and then the
 * received ones, and after them over all others in the same way. A reader that
 * stops early so misses no closure as long as it has room for them.
 */
export function pageClosuresFirst<T>(
  cursor: string | undefined,
  limit: number,
  partOf: (part: { closures: boolean; received: boolean }) => ReadPart<T>,
): Promise<Page<T>> {
  return pageOverParts(
    cursor,
    limit,
    [true, false].flatMap((closures) =>
      [false, true].map((received) => ({
        mark: `${closures ? CLOSURES : OTHERS}${received ? RECEIVED : ""}`,
        read: partOf({ closures, received }),
      })),
    ),
  );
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
