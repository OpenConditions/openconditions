/**
 * The public outbox as it is served live: the same composite `(txid, seq)`
 * cursor as {@link readOutbox}, no further back than the last 24 hours. It is
 * one page for everyone; what a peer wants of longer ago it reads under a grant.
 *
 * A request whose range reaches before that floor gets `beyondWindow: true`
 * and the `archive`: the static GeoParquet archive's latest file of each
 * record class (docs/archive.md) with its SHA-256 and size. The archive holds
 * what was current when its night's build began, so the window reaches back to
 * then, by {@link ARCHIVE_MAX_REACH_MS} at most: what changed between the
 * build and the floor is served live, and nothing falls between. What
 * a reader does with the archive is its own business; no instance lands one.
 *
 * The floor is an ADDITIONAL `WHERE created_at >= floor` on the readOutbox
 * query (via its `minCreatedAt`), composed with the composite
 * cursor and the xmin fence: pre-floor entries are never scanned, so they never
 * count against the page limit and never break gap-freeness within the window.
 */

import {
  decodeOutboxCursor,
  encodeOutboxCursor,
  OUTBOX_CURSOR_START,
  type OutboxCursor,
  type OutboxPage,
  type OutboxQuery,
  type RecordFilter,
  readOutbox,
  type WithheldEntry,
} from "@openconditions/federation";
import type postgres from "postgres";
import type { ArchiveManifest } from "./archive.js";

/** How far back (seconds) the public outbox is served live. */
export const OUTBOX_WINDOW_SEC = 86_400;

export interface OutboxWindowQuery {
  /** Serve entries strictly after this composite cursor; default the start. */
  after?: OutboxCursor | string;
  filter?: RecordFilter;
  observeSource?: OutboxQuery["observeSource"];
  /** The window instant (ISO 8601); defaults to the real clock. */
  now?: string;
  limit?: number;
  /** The latest static archive, which a page names when the request reaches before the window. */
  archive?: ArchiveManifest;
  /** The collection URL this page is part of; default "/peer/outbox". */
  partOf?: string;
  /** Extra (already-encoded) query-string appended to the `next` link. */
  nextParams?: string;
}

/**
 * How far before the floor the window reaches for the archive's night:
 * a night and a half, so a night whose build failed still leaves no gap, and
 * an archive that stopped being built never opens the journal further.
 */
const ARCHIVE_MAX_REACH_MS = 36 * 60 * 60 * 1000;

/** The floor served at `now`: the window's, or the archive's night where that is earlier, within reach. */
function servedFloorIso(now: string, archive: ArchiveManifest | undefined): string {
  const floor = Date.parse(now) - OUTBOX_WINDOW_SEC * 1000;
  if (archive === undefined) return new Date(floor).toISOString();
  const reach = Math.max(Date.parse(archive.builtAt), floor - ARCHIVE_MAX_REACH_MS);
  return new Date(Math.min(reach, floor)).toISOString();
}

/** An outbox page plus the beyond-window redirect: when the request's range
 *  reaches before the floor, `beyondWindow` is set and `archive` names the
 *  static archive's file of each class, which covers the pre-floor history. */
interface OutboxWindowPage extends OutboxPage {
  beyondWindow?: boolean;
  archive?: ArchiveManifest;
}

/** A page as read, with the entries withheld from it for their size (never sent). */
export interface OutboxWindowRead extends OutboxWindowPage {
  withheld: WithheldEntry[];
}

function normalizeCursor(after: OutboxCursor | string | undefined): OutboxCursor {
  if (after === undefined) return OUTBOX_CURSOR_START;
  if (typeof after !== "string") return after;
  const cursor = decodeOutboxCursor(after);
  if (cursor === null) throw new TypeError(`readOutboxWindow: malformed cursor "${after}"`);
  return cursor;
}

/** The newest SETTLED entry strictly after the cursor that falls before the
 *  floor, or null when there is none — i.e. whether the request's range
 *  reaches into the pre-window past the archive covers, and how far.
 *  Independent of the reader's filter: the redirect is about the time
 *  RANGE, not which types survive the filter. */
async function lastPreFloorEntry(
  sql: postgres.Sql,
  after: OutboxCursor,
  floorIso: string,
): Promise<OutboxCursor | null> {
  const [row] = await sql<{ txid: string; seq: string }[]>`
    SELECT candidate.txid::text AS txid, candidate.seq::text AS seq FROM (
    (SELECT o.txid, o.seq
      FROM conditions.federation_outbox o
     WHERE (o.txid, o.seq) > (${after.txid}::xid8, ${after.seq}::bigint)
       AND txid < pg_snapshot_xmin(pg_current_snapshot())
       AND created_at < ${floorIso}::timestamptz
     ORDER BY o.txid DESC, o.seq DESC
     LIMIT 1)
    UNION ALL
    SELECT j.pruned_xid, j.pruned_seq FROM conditions.federation_journal j
     WHERE (j.pruned_xid, j.pruned_seq) > (${after.txid}::xid8, ${after.seq}::bigint)
       AND j.pruned_xid < pg_snapshot_xmin(pg_current_snapshot())
    ) candidate ORDER BY candidate.txid DESC, candidate.seq DESC LIMIT 1`;
  return row === undefined ? null : { txid: row.txid, seq: Number(row.seq) };
}

/** Whether cursor `b` is past cursor `a` in the journal's `(txid, seq)` order. */
function isPast(a: OutboxCursor, b: OutboxCursor): boolean {
  const ta = BigInt(a.txid);
  const tb = BigInt(b.txid);
  return tb > ta || (tb === ta && b.seq > a.seq);
}

/**
 * Reads one outbox page, floored to the window, or to when the archive was
 * built where that is earlier. When the request's range reaches before the
 * floor, the page carries `beyondWindow: true` + the `archive` (the reader
 * fetches the static archive for the deep past); the live page still serves the
 * in-window entries after the cursor, gap-free. What was withheld for its size
 * is listed beside the page, for the caller to report.
 *
 * A beyond-window page that reached the end of the settled in-window entries
 * (it has no `next`) moves its `highWaterMark` on to the newest settled
 * pre-floor entry after the cursor, when that lies past it: every settled
 * in-window entry after the cursor is in the page already, and one still
 * unsettled has a higher txid, so nothing is skipped, and the reader's
 * next read starts after the stretch the window hides instead of being told
 * it is beyond the window again. The page and that entry are read in one
 * snapshot, so they agree on what is settled.
 */
export async function readOutboxWindow(
  sql: postgres.Sql,
  q: OutboxWindowQuery,
): Promise<OutboxWindowRead> {
  const nowIso = q.now ?? new Date().toISOString();
  const floorIso = servedFloorIso(nowIso, q.archive);
  const after = normalizeCursor(q.after);

  return (await sql.begin("isolation level repeatable read", async (tx) => {
    const db = tx as unknown as postgres.Sql;
    const page = await readOutbox(db, {
      after,
      ...(q.observeSource ? { observeSource: q.observeSource } : {}),
      ...(q.filter !== undefined ? { filter: q.filter } : {}),
      ...(q.limit !== undefined ? { limit: q.limit } : {}),
      ...(q.nextParams !== undefined ? { nextParams: q.nextParams } : {}),
      partOf: q.partOf ?? "/peer/outbox",
      minCreatedAt: floorIso,
      now: nowIso,
    });

    const result: OutboxWindowRead = { ...page };
    const preFloor = await lastPreFloorEntry(db, after, floorIso);
    if (preFloor !== null) {
      result.beyondWindow = true;
      if (q.archive !== undefined) result.archive = q.archive;
      const frontier = decodeOutboxCursor(page.highWaterMark);
      if (
        page.next === undefined &&
        page.cursorAhead === undefined &&
        frontier !== null &&
        isPast(frontier, preFloor)
      ) {
        result.highWaterMark = encodeOutboxCursor(preFloor);
      }
    }
    return result;
  })) as OutboxWindowRead;
}
