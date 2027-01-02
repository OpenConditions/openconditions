import { liveClauses, validityClauses } from "./live-rows.js";
import type { QueryRunner } from "./query-runner.js";
import { pageOverBoth, receivedBoxPage, receivedRelation } from "./received.js";
import {
  binder,
  hasOnlySourceFilter,
  type RecordFilters,
  readExit,
  recordFilterClauses,
} from "./record-filters.js";

type Rec = Record<string, unknown>;

export interface OfferQuery extends RecordFilters {
  /**
   * The instant offers are current at: not tombstoned, not past their expiry,
   * their validity not ended. Default now.
   */
  at?: Date;
  /** Only offers starting within this many days after `at`. */
  horizonDays?: number;
  /** The last id of the previous page. */
  cursor?: string;
  limit: number;
}

export interface OfferPage {
  records: Rec[];
  /** The cursor of the next page; null when this page is the last. */
  next: string | null;
}

/**
 * The live offers matching `q`, one keyset page: this instance's own ordered
 * by id, then those received from peers. Use one snapshot for both
 * parts of the page. A new request can see a different origin.
 */
export async function listOffers(db: QueryRunner, q: OfferQuery): Promise<OfferPage> {
  const page = await pageOverBoth(
    q.cursor,
    q.limit,
    (cursor, limit) => offerPage(db, { ...q, cursor, limit }, false),
    (cursor, limit) => offerPage(db, { ...q, cursor, limit }, true),
  );
  return { records: page.rows, next: page.next };
}

async function offerPage(
  db: QueryRunner,
  q: Omit<OfferQuery, "cursor"> & { cursor: string | undefined },
  received: boolean,
): Promise<{ rows: Rec[]; next: string | null }> {
  const params: unknown[] = [(q.at ?? new Date()).toISOString()];
  const p = binder(params);
  const live = (received ? validityClauses : liveClauses)("offer", "o", "$1");
  const { bbox, ...filters } = q;
  const clauses = [...live, ...recordFilterClauses("offer", "o", received ? filters : q, p)];
  if (q.horizonDays !== undefined) {
    clauses.push(
      `(o.valid_from IS NULL OR o.valid_from <= $1::timestamptz + make_interval(days => ${p(q.horizonDays)}))`,
    );
  }
  const relation = received ? receivedRelation.offer("$1", readExit(q.scope)) : "conditions.offer";
  if (received && bbox) {
    return receivedBoxPage(db, "offer", "o", { ...q, bbox, relation, clauses, params });
  }
  if (q.cursor !== undefined) clauses.push(`o.id > ${p(q.cursor)}`);
  const order =
    !received && hasOnlySourceFilter(q) && q.horizonDays === undefined
      ? "o.source_id, o.id"
      : "o.id";
  const rows = await db.execute<{ id: string; record: Rec }[]>(
    `SELECT o.id, o.record FROM ${relation} o
      WHERE ${clauses.join(" AND ")}
      ORDER BY ${order}
      LIMIT ${p(q.limit + 1)}`,
    params,
  );
  const page = rows.slice(0, q.limit);
  const last = page.at(-1);
  return {
    rows: page.map((r) => r.record),
    next: rows.length > q.limit && last !== undefined ? last.id : null,
  };
}
