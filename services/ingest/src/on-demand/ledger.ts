import type postgres from "postgres";
import type { WorkPermit } from "../authority/permit.js";

type Sql = postgres.Sql | postgres.TransactionSql;

/** How long a cell whose fetch failed is left alone before it is tried again. */
const FAILURE_BACKOFF_SEC = 120;

/**
 * What a stored answer for a cell is: all there is, nothing there at all, a
 * list the publisher cut, or one of which records could not be used.
 */
export type CellAnswer = "complete" | "empty" | "capped" | "partial";

/** One cell's row of `conditions.on_demand_fetch`. */
export interface LedgerEntry {
  status: "fresh" | "failed";
  fetchedAt: Date | null;
  expiresAt: Date | null;
  retryAt: Date | null;
  /** The last answer; null when there never was one. */
  answer: CellAnswer | null;
  /** Whether that answer came under the approval and the reading the source has now. */
  current: boolean;
}

/**
 * What a read does with a cell: nothing when it is `fresh` (its answer is
 * stored, unexpired and still the source's), nothing either while a failed fetch
 * `backs off`, and fetch it when it is `due` (never fetched, expired, or past
 * its backoff). Another fetch of a due cell is the fetcher's business, not the read's.
 */
export type CellState = "fresh" | "backoff" | "due";

export function cellState(entry: LedgerEntry | undefined, now: Date): CellState {
  if (entry === undefined) return "due";
  if (
    entry.status === "fresh" &&
    entry.current &&
    entry.expiresAt !== null &&
    entry.expiresAt > now
  ) {
    return "fresh";
  }
  if (entry.status === "failed" && entry.retryAt !== null && entry.retryAt > now) {
    return "backoff";
  }
  return "due";
}

interface LedgerRow {
  cell: string;
  status: LedgerEntry["status"];
  fetched_at: Date | null;
  expires_at: Date | null;
  retry_at: Date | null;
  answer: CellAnswer | null;
  current: boolean;
}

/** The ledger entries of `cells` of one source, by cell id; a cell never answered has none. */
export async function readLedger(
  sql: Sql,
  sourceId: string,
  cells: readonly string[],
): Promise<Map<string, LedgerEntry>> {
  if (cells.length === 0) return new Map();
  const rows = await sql<LedgerRow[]>`
    SELECT f.cell, f.status, f.fetched_at, f.expires_at, f.retry_at, f.answer,
           COALESCE(f.approval_epoch = p.epoch AND f.generation = p.generation
                    AND p.review IS NOT NULL, false) AS current
      FROM conditions.on_demand_fetch f
      LEFT JOIN conditions.source_approval p ON p.source_id = f.source_id
     WHERE f.source_id = ${sourceId} AND f.cell = ANY(${[...cells]}::text[])`;
  return new Map(
    rows.map((r) => [
      r.cell,
      {
        status: r.status,
        fetchedAt: r.fetched_at,
        expiresAt: r.expires_at,
        retryAt: r.retry_at,
        answer: r.answer,
        current: r.current,
      },
    ]),
  );
}

/**
 * Records a cell's answer as stored until `expiresAt`, in the transaction that
 * writes it, under the authority of the fetch: that transaction's guard keeps
 * the cell from an answer whose fetch lost it.
 */
export async function markFresh(
  tx: postgres.TransactionSql,
  permit: WorkPermit,
  cell: string,
  answer: CellAnswer,
  fetchedAt: Date,
  expiresAt: Date,
): Promise<void> {
  await tx`
    INSERT INTO conditions.on_demand_fetch
      (source_id, cell, status, answer, fetched_at, expires_at, approval_epoch, generation)
    VALUES (${permit.sourceId}, ${cell}, 'fresh', ${answer}, ${fetchedAt}, ${expiresAt},
            ${permit.approvalEpoch}, ${permit.generation})
    ON CONFLICT (source_id, cell) DO UPDATE SET
      status = 'fresh', answer = excluded.answer, fetched_at = excluded.fetched_at,
      expires_at = excluded.expires_at, approval_epoch = excluded.approval_epoch,
      generation = excluded.generation, retry_at = NULL`;
}

/**
 * Records a failed fetch of a cell, retried no sooner than the backoff, under
 * the same guard. The last good answer's facts stay: its rows are kept until
 * then, whatever becomes of the next one.
 */
export async function markFailed(
  tx: postgres.TransactionSql,
  permit: WorkPermit,
  cell: string,
  at: Date,
): Promise<void> {
  const retryAt = new Date(at.getTime() + FAILURE_BACKOFF_SEC * 1000);
  await tx`
    INSERT INTO conditions.on_demand_fetch (source_id, cell, status, retry_at)
    VALUES (${permit.sourceId}, ${cell}, 'failed', ${retryAt})
    ON CONFLICT (source_id, cell) DO UPDATE SET status = 'failed', retry_at = excluded.retry_at`;
}
