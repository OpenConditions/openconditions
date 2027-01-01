/**
 * How far back the outbox is served live: the same composite `(txid, seq)`
 * cursor as {@link readOutbox}, with a LOWER TIME FLOOR by who reads it.
 * The floor is a function of the reader's TRUST TIER (authoritative from the
 * bilateral pin, never a client field):
 *  - Tier 0 (public): the last 24 hours.
 *  - Tier 1 (peered): the last 30 days.
 *  - Tier 2 (governance): >= Tier 1 (30 days, or a configured longer window).
 *
 * A request whose range reaches before the floor gets `beyondWindow: true`
 * and the `archive`: the static GeoParquet archive's latest file of each
 * record class (docs/archive.md) with its SHA-256 and size. The archive holds
 * what was current when its night's build began, so the window reaches back to
 * then, by {@link ARCHIVE_MAX_REACH_MS} at most: what changed between the
 * build and the tier's floor is served live, and nothing falls between. What
 * a reader does with the archive is its own business; no instance lands one.
 *
 * The floor is applied as an ADDITIONAL `WHERE created_at >= now - windowSec` on
 * the readOutbox query (via its `minCreatedAt`), composed with the composite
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

/** Tier 0 (public) serves the last 24 hours. */
export const OUTBOX_WINDOW_TIER_0_SEC = 86_400;
/** Tier 1 (peered) serves the last 30 days. */
export const OUTBOX_WINDOW_TIER_1_SEC = 2_592_000;
/** Tier 2 (governance) serves at least Tier 1's window (configurable longer). */
const OUTBOX_WINDOW_TIER_2_SEC = 2_592_000;

export interface OutboxWindow {
  /** How far back (seconds before `now`) this tier serves live. */
  maxAgeSec: number;
}

/**
 * The live-serve window for a trust tier. Tier 2 is at least Tier 1's window;
 * a configured `governanceWindowSec` widens it but can never shrink it below
 * Tier 1 (a governance anchor never sees less history than a plain peer).
 */
export function outboxWindowForTier(
  tier: 0 | 1 | 2,
  governanceWindowSec: number = OUTBOX_WINDOW_TIER_2_SEC,
): OutboxWindow {
  switch (tier) {
    case 0:
      return { maxAgeSec: OUTBOX_WINDOW_TIER_0_SEC };
    case 1:
      return { maxAgeSec: OUTBOX_WINDOW_TIER_1_SEC };
    case 2: {
      // A non-finite override (NaN/±Infinity) must never reach `new Date`;
      // fall back to the Tier-1 floor, which a governance anchor never dips below.
      const configured = Number.isFinite(governanceWindowSec)
        ? governanceWindowSec
        : OUTBOX_WINDOW_TIER_2_SEC;
      return { maxAgeSec: Math.max(configured, OUTBOX_WINDOW_TIER_1_SEC) };
    }
  }
}

/**
 * The `minCreatedAt` ISO instant for a tier's window: `now - windowSec`. The one
 * place the tier floor is turned into a scan bound, shared by every journal
 * channel (the outbox and the SSE stream) so the tier CEILING
 * is uniform — an entry older than this is unreachable live and lives only in the
 * static archive.
 */
export function outboxFloorIso(tier: 0 | 1 | 2, now: string, governanceWindowSec?: number): string {
  const window = outboxWindowForTier(tier, governanceWindowSec);
  return new Date(Date.parse(now) - window.maxAgeSec * 1000).toISOString();
}

export interface OutboxWindowQuery {
  /** Serve entries strictly after this composite cursor; default the start. */
  after?: OutboxCursor | string;
  filter?: RecordFilter;
  offeredSources?: readonly string[];
  resetXid?: string;
  observeSource?: OutboxQuery["observeSource"];
  /** The peer's trust tier — authoritative from the pinned peer record. */
  tier: 0 | 1 | 2;
  /** The window instant (ISO 8601); defaults to the real clock. */
  now?: string;
  limit?: number;
  /** The latest static archive, which a page names when the request reaches before the window. */
  archive?: ArchiveManifest;
  /** The collection URL this page is part of; default "/peer/outbox". */
  partOf?: string;
  /** Extra (already-encoded) query-string appended to the `next` link. */
  nextParams?: string;
  /** Tier-2 window override in seconds; see {@link outboxWindowForTier}. */
  governanceWindowSec?: number;
}

/**
 * How far before a tier's floor the window reaches for the archive's night:
 * a night and a half, so a night whose build failed still leaves no gap, and
 * an archive that stopped being built never opens the journal further.
 */
const ARCHIVE_MAX_REACH_MS = 36 * 60 * 60 * 1000;

/** The floor served: the tier's, or the archive's night where that is earlier, within reach. */
function servedFloorIso(tierFloor: string, archive: ArchiveManifest | undefined): string {
  if (archive === undefined) return tierFloor;
  const floor = Date.parse(tierFloor);
  const reach = Math.max(Date.parse(archive.builtAt), floor - ARCHIVE_MAX_REACH_MS);
  return reach < floor ? new Date(reach).toISOString() : tierFloor;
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
 *  Independent of the subscriber filter: the redirect is about the time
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
 * Reads one outbox page, floored to the
 * peer's tier window, or to when the archive was built where that is earlier.
 * When the request's range reaches before the floor, the page carries
 * `beyondWindow: true` + the `archive` (the peer fetches the static archive
 * for the deep past); the live page still serves the in-window entries after
 * the cursor, gap-free. What was withheld for its size is listed beside the
 * page, for the caller to report.
 *
 * A beyond-window page that reached the end of the settled in-window entries
 * (it has no `next`) moves its `highWaterMark` on to the newest settled
 * pre-floor entry after the cursor, when that lies past it: every settled
 * in-window entry after the cursor is in the page already, and one still
 * unsettled has a higher txid, so nothing is skipped, and the subscriber's
 * next read starts after the stretch the window hides instead of being told
 * it is beyond the window again. The page and that entry are read in one
 * snapshot, so they agree on what is settled.
 */
export async function readOutboxWindow(
  sql: postgres.Sql,
  q: OutboxWindowQuery,
): Promise<OutboxWindowRead> {
  const nowIso = q.now ?? new Date().toISOString();
  const floorIso = servedFloorIso(outboxFloorIso(q.tier, nowIso, q.governanceWindowSec), q.archive);
  const after = normalizeCursor(q.after);

  return (await sql.begin("isolation level repeatable read", async (tx) => {
    const db = tx as unknown as postgres.Sql;
    const page = await readOutbox(db, {
      after,
      ...(q.observeSource ? { observeSource: q.observeSource } : {}),
      ...(q.offeredSources === undefined ? {} : { offeredSources: q.offeredSources }),
      ...(q.resetXid ? { resetXid: q.resetXid } : {}),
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
