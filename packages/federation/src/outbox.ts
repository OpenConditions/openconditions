/**
 * The federation outbox journal read (`conditions.federation_outbox`): the
 * events of the records this instance publishes, each written with its change
 * by the publishing transaction (`SourcePublication` in the storage package),
 * and by the reconcile of a source that was withheld from copies or opened again. A
 * reading has none, so a page never carries one.
 *
 * An entry holds the record as the public could see it at that change. It is
 * checked again when it is read, against what the instance may tell now:
 * extras only from a source that federates them, nothing of a source now
 * withheld from copies or read from a peer, only public licences, and only what
 * the subscriber's filter keeps (`applyRecordFilter`). Delete entries carry the
 * reason and the revision the record ended at, and no record. An erasure takes
 * every entry of its record out of the journal and leaves one that names the
 * place they told of: who read one of them knows which record it was.
 *
 * Who reads it: anyone, the last day of it (`GET /peer/outbox`), and the push
 * to peers. What a peer pulls it pulls under a grant, one source at a time
 * and in that source's own order (publish/events.ts).
 *
 * THE CURSOR. The events of one source are ordered by its version and their
 * ordinal, and no order holds between sources. A page spans every source, so
 * it walks the journal by `(txid, seq)` instead: `seq` advances per row, but
 * `txid` (`pg_current_xact_id()`) is assigned at a transaction's FIRST write
 * and shared by all its rows, so an earlier-txid multi-row write can hold
 * HIGHER interleaved seqs than a later-txid concurrent writer. A bare `seq`
 * cursor, even fenced by xmin, would advance past the later writer's lower
 * seqs and permanently skip them once it commits. By `(txid, seq)` no
 * in-flight transaction's rows can sort below the cursor, so a later-committing
 * row is always beyond it and is delivered on the next poll — never skipped.
 * Delivery is complete, not ordered: a transaction that took its id before it
 * waited for its source's lock is served before the one it waited for. A
 * subscriber orders a record's changes by their revisions.
 *
 * A cursor belongs to one database history, which the journal's epoch names
 * (journal.ts); every page states it, and a page for a cursor this history has
 * not reached says so (`cursorAhead`) instead of answering an empty page that
 * looks like a quiet journal.
 *
 * A page also stays within a byte budget ({@link OUTBOX_PAGE_MAX_ENTRY_BYTES})
 * a receiver accepts: it ends early, with `next`, before the entry that would
 * take it over, and an entry too large for any page is withheld (left out, the
 * cursor moving past it) and reported to the caller, never sent. The records
 * are read a few at a time once the rest of their entries says they may be
 * sent, so a page reads little more than it carries.
 */
import { createHash } from "node:crypto";
import { recordWithheld, type SourceExit } from "@openconditions/core";
import { federatedSnapshot, isPublicLicense } from "@openconditions/ingest-framework";
import type { RecordClass } from "@openconditions/model";
import type { PriorSelectionFacts } from "@openconditions/storage";
import type postgres from "postgres";
import {
  applyRecordFilter,
  type FederatedRecord,
  matchedBefore,
  type OutboxEntry,
  type RecordFilter,
} from "./record-filter.js";
import { sortedKeys } from "./sorted-keys.js";

export type OutboxOperation = "create" | "update" | "delete" | "erase";

/**
 * The composite journal cursor. `txid` is the row's creating transaction id
 * (`xid8`, kept as a decimal string — it is 64-bit and monotonic but not a
 * safe JS integer over a long-lived DB); `seq` is the per-row identity. The
 * ordering authority is `(txid, seq)` ascending.
 */
export interface OutboxCursor {
  txid: string;
  seq: number;
}

/** The cursor floor that serves the whole journal from the start. */
export const OUTBOX_CURSOR_START: OutboxCursor = { txid: "0", seq: 0 };

/** Encodes a cursor for the wire as `"<txid>.<seq>"` (both URL-safe). */
export function encodeOutboxCursor(cursor: OutboxCursor): string {
  return `${cursor.txid}.${cursor.seq}`;
}

/** The largest `xid8`, 2^64 − 1: a larger `txid` would fail Postgres's cast. */
const MAX_TXID = 18446744073709551615n;

/**
 * Parses a `"<txid>.<seq>"` wire cursor. Returns null (never throws) on any
 * malformed input so callers fail closed (the route answers 400). Only the
 * canonical spelling is accepted, so one position has one wire form and
 * cursors can be compared as strings: each part is `0` or a decimal integer
 * without leading zeros, `txid` at most 2^64 − 1 and `seq` a safe JS integer.
 * The pattern bounds the digits before anything is converted, so a huge
 * string never becomes a BigInt.
 */
export function decodeOutboxCursor(value: string): OutboxCursor | null {
  const match = /^(0|[1-9]\d{0,19})\.(0|[1-9]\d{0,15})$/.exec(value);
  if (match === null) return null;
  const txid = match[1];
  if (txid === undefined || BigInt(txid) > MAX_TXID) return null;
  const seq = Number(match[2]);
  if (!Number.isSafeInteger(seq)) return null;
  return { txid, seq };
}

/** Coerces the `after` union to a cursor; a wire string round-trips through
 *  {@link decodeOutboxCursor} (throws on a malformed non-null string so a bad
 *  internal cursor fails loudly — the route validates untrusted input first). */
function normalizeCursor(after: OutboxCursor | string | undefined): OutboxCursor {
  if (after === undefined) return OUTBOX_CURSOR_START;
  if (typeof after !== "string") return after;
  const cursor = decodeOutboxCursor(after);
  if (cursor === null) throw new TypeError(`readOutbox: malformed cursor "${after}"`);
  return cursor;
}

export interface OutboxQuery {
  /** Return entries strictly after this composite cursor; default the start.
   *  Accepts either the parsed `{txid, seq}` or its wire form `"<txid>.<seq>"`
   *  (e.g. a prior page's `highWaterMark` replayed straight back). */
  after?: OutboxCursor | string;
  filter?: RecordFilter;
  offeredSources?: readonly string[];
  /**
   * The PUSH-CHANNEL restriction: when set, the SQL scan returns ONLY priority
   * entries (a situation that closes a road or all its lanes, or is an incident,
   * or was before the change) plus every delete — a retraction always propagates. The frontier
   * ({@link OutboxPage.highWaterMark}) is then computed over the priority
   * subsequence, so a webhook/SSE channel's cursor advances ONLY across
   * priority entries and can never be advanced past a non-priority (but
   * subscriber-filter-matching) one — that entry simply is not part of the push
   * channel. Completeness is the PEER's independent pull's job, never the push
   * channel's. Applied at SQL, not post-filter, so a run of >`limit`
   * non-priority entries cannot starve the channel.
   */
  priorityOnly?: boolean;
  /**
   * A LOWER TIME FLOOR (ISO 8601): when set, only entries whose `created_at` is
   * `>=` this instant are scanned — composed as an ADDITIONAL `WHERE` alongside
   * the composite cursor and the xmin fence, so gap-freeness within the floor is
   * preserved (pre-floor entries are simply never scanned, never counted against
   * the limit). Set by the tier that reads.
   */
  minCreatedAt?: string;
  /** Page size; default {@link OUTBOX_DEFAULT_LIMIT}, capped at {@link OUTBOX_MAX_LIMIT}. */
  limit?: number;
  /** The collection URL this page is part of; default "/peer/outbox". */
  partOf?: string;
  /** Extra query-string (already encoded) appended to the `next` link so a
   *  subscriber's filter survives pagination. */
  nextParams?: string;
  /** Filter evaluation instant (ISO 8601); defaults to the real clock. */
  now?: string;
}

export interface OutboxPage {
  type: "OrderedCollectionPage";
  partOf: string;
  next?: string;
  /**
   * The `(txid, seq)` composite cursor of the last entry this page covers,
   * wire-encoded — an all-filtered page still advances it; a page that ended
   * early for its size stops before the entry that did not fit. Equal to the
   * request `after` (encoded) when nothing stable is new. This is the exact
   * string a subscriber stores and replays as `after` on its next poll.
   */
  highWaterMark: string;
  /**
   * Set (true) ONLY on a `priorityOnly` PUSH page: a self-describing hint that
   * this page carries the priority subsequence, not every matching entry — the
   * receiving peer must run an independent `/peer/outbox` pull for completeness.
   * The pull response is complete and NEVER sets this.
   */
  priorityRestricted?: boolean;
  /**
   * The journal's epoch: which database history the cursors belong to. A
   * subscriber whose stored epoch differs reads the journal again from the
   * start.
   */
  epoch: string;
  /**
   * Set (true) only when the request's cursor names a transaction this
   * journal has not reached: the cursor belongs to a history the database no
   * longer has (it went back). The page then has no entries and its
   * `highWaterMark` echoes the cursor; the subscriber reads from the start.
   */
  cursorAhead?: true;
  /** Surviving entries in `(txid, seq)` order; filtered-out entries leave gaps. */
  orderedItems: OutboxEntry[];
}

export const OUTBOX_DEFAULT_LIMIT = 100;
export const OUTBOX_MAX_LIMIT = 500;

/**
 * The most bytes the entries of one page may take together, each measured as
 * the UTF-8 length of its JSON. It leaves room under the 1 MiB a receiver
 * accepts for the page around them (an archive manifest included).
 */
export const OUTBOX_PAGE_MAX_ENTRY_BYTES = 900_000;

/** An entry larger than a whole page may be, which is therefore never federated. */
export interface WithheldEntry {
  recordClass: string;
  recordId: string;
  bytes: number;
}

/**
 * A page as read, with the entries withheld from it for their size. The
 * withheld list is for the caller to report; it is not part of the page and
 * is never sent ({@link wirePage}).
 */
export interface OutboxRead extends OutboxPage {
  withheld: WithheldEntry[];
}

/** The page of a read as it goes on the wire, without what was withheld. */
export function wirePage<P extends OutboxRead>(read: P): Omit<P, "withheld"> {
  const { withheld: _withheld, ...page } = read;
  return page;
}

/** The UTF-8 length of an entry's JSON: what it adds to a page. */
export function entryBytes(entry: unknown): number {
  return Buffer.byteLength(JSON.stringify(entry), "utf8");
}

/** What an entry says without its record. */
interface JournalRow {
  seq: string;
  txid: string;
  source_id: string;
  version: string;
  ordinal: number;
  position: string;
  operation: OutboxOperation;
  record_class: RecordClass;
  /** Null on an erasure, with everything else that says which record it was. */
  record_id: string | null;
  canonical_id: string | null;
  kind: string | null;
  domain: string | null;
  before: PriorSelectionFacts | null;
  license: string | null;
  access_mode: string | null;
  after: { bbox: [number, number, number, number] | null } | null;
  tombstone_reason: string | null;
  revision: number | null;
  created_at: Date;
  source_epoch: string | null;
  extras_federate: boolean | null;
  /** The exits closed to the source now; null for one the catalogue does not hold. */
  withheld: SourceExit[] | null;
  /** This instance speaks for the source now. */
  own: boolean;
}

/** Records read at once. */
const SNAPSHOTS_AT_ONCE = 32;

/** Whether an entry ends its record for whoever was told of it. */
const endsRecord = ({ operation }: JournalRow) => operation === "delete" || operation === "erase";

/**
 * Whether the new body could match, before loading a snapshot. Retractions
 * are evaluated separately using only the facts of the previous body.
 */
function maySend(row: JournalRow, filter: RecordFilter | undefined): boolean {
  if (endsRecord(row)) return false;
  if (filter?.classes !== undefined && !filter.classes.includes(row.record_class)) return false;
  if (filter?.kinds !== undefined && !filter.kinds.includes(row.kind ?? "")) return false;
  if (filter?.domains !== undefined && !filter.domains.includes(row.domain ?? "")) return false;
  if (filter?.bbox === undefined) return true;
  const box = row.after?.bbox ?? null;
  if (box === null) return false;
  const [west, south, east, north] = filter.bbox;
  return box[2] >= west && box[0] <= east && box[3] >= south && box[1] <= north;
}

/** The wire entry of a journal row; undefined for a record the outbox never carries. */
function rowToEntry(
  row: JournalRow,
  snapshot: FederatedRecord | undefined,
): OutboxEntry | undefined {
  const place = {
    seq: Number(row.seq),
    txid: row.txid,
    sourceId: row.source_id,
    sourceEpoch: row.source_epoch ?? "",
    version: Number(row.version),
    ordinal: row.ordinal,
    recordClass: row.record_class,
    position: Number(row.position),
    createdAt: row.created_at.toISOString(),
  };
  if (row.operation === "erase") return { ...place, operation: "erase" };
  const base = {
    ...place,
    recordId: row.record_id ?? "",
    canonicalId: row.canonical_id,
    kind: row.kind ?? "",
    domain: row.domain ?? "",
  };
  if (row.operation === "delete") {
    return {
      ...base,
      operation: "delete",
      tombstone: true,
      ...(row.tombstone_reason === null ? {} : { reason: row.tombstone_reason }),
      ...(row.revision === null ? {} : { revision: row.revision }),
    };
  }
  const origin = (snapshot as { provenance?: { origin?: string } } | undefined)?.provenance?.origin;
  const record =
    snapshot === undefined || recordWithheld(row.withheld ?? [], origin, "copy")
      ? undefined
      : federatedSnapshot(snapshot, { federateExtras: row.extras_federate === true });
  return record === undefined ? undefined : { ...base, operation: row.operation, record };
}

/** Where a cursor stands against the journal: its epoch, and whether the cursor is ahead of it. */
export interface CursorStanding {
  epoch: string;
  cursorAhead: boolean;
}

/**
 * The journal's epoch, and whether `cursor` names a transaction this history
 * has not reached. A cursor whose txid is at or past the snapshot's xmin is
 * one this journal never handed out (a page's high-water mark always lies
 * below the xmin of its time, and xmin never goes back within one history).
 */
export async function readCursorStanding(
  sql: postgres.ISql,
  cursor: OutboxCursor | string,
): Promise<CursorStanding> {
  const { txid } = normalizeCursor(cursor);
  const [journal] = await sql<{ epoch: string; ahead: boolean }[]>`
    SELECT epoch::text AS epoch,
           ${txid}::xid8 >= pg_snapshot_xmin(pg_current_snapshot()) AS ahead
      FROM conditions.federation_journal`;
  if (journal === undefined) throw new Error("conditions.federation_journal has no row");
  return { epoch: journal.epoch, cursorAhead: journal.ahead };
}

/**
 * Reads one outbox page: entries strictly after the composite `(txid, seq)`
 * cursor, in `(txid, seq)` order, `limit` rows scanned at most, with the
 * subscriber's filter applied at source.
 *
 * TWO defences, both load-bearing and both required:
 *  - the `(txid, seq)` composite cursor + `ORDER BY txid, seq` makes the cursor
 *    advance in TRANSACTION order, so a later-committing transaction whose rows
 *    interleave BELOW an earlier transaction's seqs is still beyond the cursor
 *    (its txid is higher) and delivered later;
 *  - the xmin fence (`txid < pg_snapshot_xmin(pg_current_snapshot())`) refuses
 *    to serve any row whose creating transaction — or any older one — could
 *    still be in flight, so the cursor never advances past a txid that has not
 *    fully settled. Together: no skip under arbitrary interleaving, at the cost
 *    of a bounded delivery delay while a long writer transaction is open.
 *
 * `highWaterMark` is the composite cursor of the last SCANNED row (so an
 * all-filtered page still advances the subscriber), wire-encoded, and equals
 * the request `after` when nothing stable is new. Re-reading the same cursor is
 * idempotent — the journal is append-only.
 *
 * The page's entries stay within {@link OUTBOX_PAGE_MAX_ENTRY_BYTES}: the
 * scanned rows are walked in order, and the first kept entry that would take
 * the page over ends it before that row, with `next` set and the frontier at
 * the row before. An entry over the budget on its own is withheld: left out
 * and stepped over like one the filter drops, and listed in `withheld`.
 *
 * Every page carries the journal's epoch, and says `cursorAhead` for a cursor
 * this journal never handed out ({@link readCursorStanding}).
 */
export async function readOutbox(sql: postgres.ISql, q: OutboxQuery): Promise<OutboxRead> {
  const after = normalizeCursor(q.after);
  const limit = Math.min(Math.max(q.limit ?? OUTBOX_DEFAULT_LIMIT, 1), OUTBOX_MAX_LIMIT);
  const partOf = q.partOf ?? "/peer/outbox";
  const now = q.now ?? new Date().toISOString();

  const journal = await readCursorStanding(sql, after);

  // The push-channel restriction, applied AT SQL so the frontier is over the
  // priority subsequence (a delete always stays in the channel).
  const priorityClause = q.priorityOnly
    ? sql`AND (o.operation IN ('delete', 'erase')
    OR 'true' IN (o.before ->> 'priority', o.after ->> 'priority'))`
    : sql``;

  // The floor of the tier that reads: only entries at or after this instant are
  // scanned. Composed with the cursor + fence, so within-floor gap-freeness holds.
  const floorClause =
    q.minCreatedAt !== undefined ? sql`AND o.created_at >= ${q.minCreatedAt}::timestamptz` : sql``;

  const rows = await sql<JournalRow[]>`
    SELECT o.seq::text AS seq, o.txid::text AS txid, o.source_id, o.version::text AS version,
           o.ordinal, o.position::text AS position, o.operation, o.record_class, o.record_id,
           o.canonical_id, o.kind, o.domain, o.before, o.after, o.tombstone_reason, o.revision, o.created_at,
           p.epoch::text AS source_epoch, src.extras_federate, src.withheld, src.license,src.access_mode,
           conditions.source_is_own(o.source_id) AS own
    FROM conditions.federation_outbox o
    LEFT JOIN conditions.source src ON src.id = o.source_id
    LEFT JOIN conditions.source_publication p ON p.source_id = o.source_id
    WHERE (o.txid, o.seq) > (${after.txid}::xid8, ${after.seq}::bigint)
      AND o.txid < pg_snapshot_xmin(pg_current_snapshot())
      ${priorityClause}
      ${floorClause}
    ORDER BY o.txid ASC, o.seq ASC
    LIMIT ${limit}`;

  // An entry is never rewritten, so its record is read after it and only if it
  // may be sent. An erasure may have deleted it since: its own entry follows.
  const offered = (row: JournalRow) =>
    (q.offeredSources === undefined || q.offeredSources.includes(row.source_id)) &&
    (row.operation === "erase" ||
      (row.own &&
        !row.withheld?.includes("copy") &&
        (row.access_mode === null ||
          (row.access_mode === "bulk" && isPublicLicense(row.license ?? "")))));
  const waiting = rows.filter((row) => offered(row) && maySend(row, q.filter));
  const snapshots = new Map<string, FederatedRecord>();
  const snapshotOf = async (row: JournalRow): Promise<FederatedRecord | undefined> => {
    const at = waiting.indexOf(row);
    if (at >= 0) {
      const batch = waiting.splice(0, at + SNAPSHOTS_AT_ONCE).slice(at);
      snapshots.clear();
      const read = await sql<{ seq: string; snapshot: FederatedRecord }[]>`
        SELECT seq::text AS seq, snapshot FROM conditions.federation_outbox
         WHERE seq = ANY(${batch.map((r) => r.seq)}::bigint[]) AND snapshot IS NOT NULL`;
      for (const { seq, snapshot } of read) snapshots.set(seq, snapshot);
    }
    return snapshots.get(row.seq);
  };

  let frontier: OutboxCursor = after;
  let bytes = 0;
  let cut = false;
  const orderedItems: OutboxEntry[] = [];
  const withheld: WithheldEntry[] = [];
  for (const row of rows) {
    let entry: OutboxEntry | undefined;
    if (offered(row)) {
      if (row.operation === "erase") entry = rowToEntry(row, undefined);
      else {
        const stated = maySend(row, q.filter) ? rowToEntry(row, await snapshotOf(row)) : undefined;
        const [after] = stated === undefined ? [] : applyRecordFilter([stated], q.filter, now);
        if (after?.record !== undefined) entry = after;
        else if (
          row.before &&
          !recordWithheld(row.withheld ?? [], row.before.origin, "copy") &&
          matchedBefore(row.before, row.record_class, q.filter, now)
        ) {
          // Never send the replacement body's kind, domain or canonical id outside its scope.
          entry = rowToEntry(
            {
              ...row,
              operation: "delete",
              kind: row.before.kind,
              domain: row.before.domain,
              canonical_id: row.operation === "delete" ? row.canonical_id : null,
              tombstone_reason:
                row.tombstone_reason ??
                (stated?.record?.evidence?.state === "expired" ? "expired" : "withdrawn"),
            },
            undefined,
          );
        }
      }
    }
    if (entry !== undefined) {
      const size = entryBytes(entry);
      if (size > OUTBOX_PAGE_MAX_ENTRY_BYTES) {
        withheld.push({
          recordClass: entry.recordClass,
          recordId: entry.recordId ?? "",
          bytes: size,
        });
      } else if (bytes + size > OUTBOX_PAGE_MAX_ENTRY_BYTES) {
        cut = true;
        break;
      } else {
        orderedItems.push(entry);
        bytes += size;
      }
    }
    frontier = { txid: row.txid, seq: Number(row.seq) };
  }
  const highWaterMark = encodeOutboxCursor(frontier);

  const page: OutboxRead = {
    type: "OrderedCollectionPage",
    partOf,
    highWaterMark,
    epoch: journal.epoch,
    orderedItems,
    withheld,
  };
  if (q.priorityOnly) page.priorityRestricted = true;
  if (journal.cursorAhead) page.cursorAhead = true;
  if (cut || rows.length === limit) {
    const params = q.nextParams ? `&${q.nextParams}` : "";
    page.next = `${partOf}?after=${highWaterMark}${params}`;
  }
  return page;
}

/**
 * The strong ETag for a page. Supply the serialized response body for
 * conditional requests: a record can age out of the filter without moving
 * the frontier. The height is the fenced page's own composite frontier
 * ({@link OutboxPage.highWaterMark}, the encoded `(txid, seq)`) — deriving it
 * from the same query that built the body makes the ETag and the body one
 * consistent snapshot (a row landing between two queries cannot make the body
 * outrun the ETag height). It advances exactly when this representation's
 * stable content changes; the composite `after`, `limit`, and the filter are
 * all folded in so two requests that differ in any of them never share a strong
 * ETag (a different `limit` is a different representation, not a false 304). The
 * requester's tier is folded in too: an anonymous (Tier-0) and an authenticated
 * (Tier-1/2) request see a different time-floored window at the same cursor and
 * must never collide on one ETag. So is the night of the archive a page names,
 * which moves the floor and the archive the page states, and the journal's
 * epoch: an empty page of a new epoch at the same cursor is a different
 * representation, and a conditional request must not get a 304 for it.
 */
export function outboxEtag(
  height: string,
  epoch: string,
  after: OutboxCursor,
  limit: number,
  filter: RecordFilter | undefined,
  tier?: 0 | 1 | 2,
  archiveBuiltAt?: string,
  body?: Uint8Array,
): string {
  const canon = JSON.stringify(
    sortedKeys({
      epoch,
      after: encodeOutboxCursor(after),
      limit,
      filter: filter ?? null,
      tier: tier ?? null,
      archive: archiveBuiltAt ?? null,
    }),
  );
  const digest = createHash("sha256").update(canon);
  if (body !== undefined) digest.update(body);
  const hash = digest.digest("hex").slice(0, 16);
  return `"${height}-${hash}"`;
}
