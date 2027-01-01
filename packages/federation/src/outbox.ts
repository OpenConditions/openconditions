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
 * The cursor spans sources. A publication takes a transaction fence under
 * its source lock, at least its writer's xid and at least the previous
 * publication's fence. Equal fences are ordered by the entry sequence
 * allocated under that same lock. Thus (txid, seq) preserves (version,
 * ordinal) within a source. No order is promised between sources.
 *
 * A cursor belongs to one database history, which the journal's epoch names
 * (journal.ts); every page states it, and a page for a cursor this history has
 * not reached says so (`cursorAhead`) instead of answering an empty page that
 * looks like a quiet journal.
 *
 * A page also stays within a byte budget ({@link OUTBOX_PAGE_MAX_ENTRY_BYTES})
 * a receiver accepts: it ends early, with `next`, before the entry that would
 * take it over. An entry too large for any page ends one with a gap. The records
 * are read a few at a time once the rest of their entries says they may be
 * sent, so a page reads little more than it carries.
 */
import { createHash } from "node:crypto";
import { recordWithheld } from "@openconditions/core";
import { federatedSnapshot } from "@openconditions/ingest-framework";
import type { RecordClass } from "@openconditions/model";
import type { PriorSelectionFacts, SelectionFacts } from "@openconditions/storage";
import type postgres from "postgres";
import { EVIDENCE_TIERS } from "./contract/selection.js";
import { loadPublishedSources, mayIdentify, type PublishedSource } from "./publish/grants.js";
import {
  applyRecordFilter,
  type FederatedRecord,
  matchedBefore,
  type OutboxEntry,
  type RecordFilter,
} from "./record-filter.js";
import { sortedKeys } from "./sorted-keys.js";

export type OutboxOperation = "create" | "update" | "delete" | "exit" | "erase";

/**
 * The composite journal cursor. `txid` is the publication's transaction fence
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
  /** Latest narrowing of this peer's journal offer, at (resetXid, 0). */
  resetXid?: string;
  /** Bind the publication permit to the source state used for this page. */
  observeSource?: (source: PublishedSource) => void;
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
  /** A missing transition at the end of the page. Reset before acknowledging this cursor. */
  gap?: {
    reason: "restricted" | "oversize" | "unproven";
    reset: true;
    /** Webhook target and filter, stable across lease changes. */
    scope?: string;
    /** On webhooks, the subscription's class filter, never the missing entry's class. */
    classes?: RecordClass[];
  };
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
  operation: Exclude<OutboxOperation, "exit">;
  record_class: Exclude<RecordClass, "observation">;
  /** Null on an erasure, with everything else that says which record it was. */
  record_id: string | null;
  canonical_id: string | null;
  kind: string | null;
  domain: string | null;
  before: PriorSelectionFacts | null;
  after: SelectionFacts | null;
  tombstone_reason: string | null;
  revision: number | null;
  created_at: Date;
}

/** Records read at once. */
const SNAPSHOTS_AT_ONCE = 32;

/** Whether an entry ends its record for whoever was told of it. */
const endsRecord = ({ operation }: JournalRow) => operation === "delete" || operation === "erase";

/**
 * Whether the new body could match, before loading a snapshot. Retractions
 * are evaluated separately using only the facts of the previous body.
 */
function maySend(row: JournalRow, { filter, priorityOnly }: OutboxQuery): boolean {
  if (endsRecord(row) || (priorityOnly && !row.after?.priority)) return false;
  if (filter?.classes !== undefined && !filter.classes.includes(row.record_class)) return false;
  if (filter?.kinds !== undefined && !filter.kinds.includes(row.kind ?? "")) return false;
  if (filter?.domains !== undefined && !filter.domains.includes(row.domain ?? "")) return false;
  if (filter?.bbox === undefined) return true;
  const box = row.after?.bbox ?? null;
  if (box === null) return false;
  const [west, south, east, north] = filter.bbox;
  return box[2] >= west && box[0] <= east && box[3] >= south && box[1] <= north;
}

type GapReason = NonNullable<OutboxPage["gap"]>["reason"];

/** A disabled class can still retract or erase a record. No hold delays an erasure. */
function mayPublish(row: JournalRow, source: PublishedSource): boolean {
  if (row.operation === "erase") return true;
  if (!source.own || !source.open || source.rebuilding) return false;
  if (row.operation === "delete") return true;
  // A class re-enabled after a silent interval must not replay old positives as current.
  return (
    source.journalled.includes(row.record_class) &&
    Number(row.version) >= (source.eventsSince[row.record_class] ?? 0)
  );
}

/** A proven miss costs no wire entry. Anything a former holder might need to undo costs a reset. */
function projectEntry(
  row: JournalRow,
  source: PublishedSource | undefined,
  snapshot: FederatedRecord | undefined,
  q: OutboxQuery,
  now: string,
): OutboxEntry | GapReason | undefined {
  const prior = row.before;
  const matched =
    (!q.priorityOnly || row.operation === "delete" || prior?.priority === true) &&
    matchedBefore(prior, row.record_class, q.filter, now);
  const possible = maySend(row, q);
  if (!possible && !matched && !endsRecord(row)) return undefined;
  if (row.operation === "delete" && !matched && prior) return undefined;
  if (!source || !mayPublish(row, source)) return "restricted";
  const place = {
    seq: Number(row.seq),
    txid: row.txid,
    sourceId: row.source_id,
    sourceEpoch: source.epoch ?? "",
    version: Number(row.version),
    ordinal: row.ordinal,
    recordClass: row.record_class,
    position: Number(row.position),
    createdAt: row.created_at.toISOString(),
  };
  if (row.operation === "erase") return { ...place, operation: "erase" };
  if (!row.record_id) return "unproven";
  const recordId = row.record_id;
  const deniedBefore = matched && !mayIdentify(source, prior?.origin);
  if (possible) {
    if (!snapshot) return "unproven";
    if (recordWithheld(source.withheld, snapshot.provenance.origin, "copy")) return "restricted";
    const record = federatedSnapshot(snapshot, { federateExtras: source.extrasFederate });
    if (!record) return "unproven";
    const [visible] = applyRecordFilter(
      [
        {
          ...place,
          recordId,
          record,
          operation: matched && !deniedBefore ? "update" : "create",
          canonicalId: row.canonical_id,
          kind: row.kind ?? "",
          domain: row.domain ?? "",
        },
      ],
      q.filter,
      now,
    );
    if (visible) return visible;
  }
  if (deniedBefore) return "restricted";
  if (!prior) return row.operation === "delete" ? "unproven" : undefined;
  if (!matched) return undefined;
  // Leaving a filter says nothing about whether a wider grant still covers the record.
  // Never identify the replacement or disclose its new kind or canonical id.
  const end = {
    ...place,
    recordId,
    kind: prior.kind,
    domain: prior.domain,
    ...(row.revision === null ? {} : { revision: row.revision }),
  };
  const evidence = row.after?.evidence;
  const withdrawn =
    prior.origin === "crowd" &&
    evidence !== undefined &&
    !EVIDENCE_TIERS.some((tier) => tier === evidence);
  if (row.operation !== "delete" && !withdrawn) return { ...end, operation: "exit" };
  return {
    ...end,
    operation: "delete",
    tombstone: true,
    canonicalId: row.operation === "delete" ? row.canonical_id : null,
    reason: row.tombstone_reason ?? (evidence === "expired" ? "expired" : "withdrawn"),
  };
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
 * Only entries with txid below the snapshot's xmin are settled. Every
 * writer's fence covers at least its own xid, including when another source
 * interleaves lower sequence numbers. No open writer can add a row behind
 * this cursor. Sequence numbers alone would skip such rows.
 *
 * `highWaterMark` is the composite cursor of the last SCANNED row (so an
 * all-filtered page still advances the subscriber), wire-encoded, and equals
 * the request `after` when nothing stable is new. A retry applies current
 * rights again and can therefore return a reset in place of a record.
 *
 * The page's entries stay within {@link OUTBOX_PAGE_MAX_ENTRY_BYTES}: the
 * scanned rows are walked in order, and the first kept entry that would take
 * the page over ends it before that row, with `next` set and the frontier at
 * the row before. An entry over the budget on its own ends the page with
 * a gap. Only the publisher sees its identity in `withheld`.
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
  // An offer withdrawal has its own cursor, before any positive sequence
  // number at that fence. It must not pass an unsettled writer either.
  const reset =
    q.resetXid && BigInt(q.resetXid) > BigInt(after.txid)
      ? { txid: q.resetXid, seq: 0 }
      : undefined;
  const beforeReset = reset ? sql`AND o.txid < ${reset.txid}::xid8` : sql``;
  // Check before the row scan. An older writer that commits during the
  // scan must not make a reset look safe after its rows were missed.
  const settledReset = reset && !(await readCursorStanding(sql, reset)).cursorAhead;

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
           o.canonical_id, o.kind, o.domain, o.before, o.after, o.tombstone_reason, o.revision, o.created_at
    FROM conditions.federation_outbox o
    WHERE (o.txid, o.seq) > (${after.txid}::xid8, ${after.seq}::bigint)
      AND o.txid < pg_snapshot_xmin(pg_current_snapshot())
      ${beforeReset}
      ${priorityClause}
      ${floorClause}
    ORDER BY o.txid ASC, o.seq ASC
    LIMIT ${limit}`;

  // Advance over excluded traffic without looking at its bodies or resetting
  // the subscription. Actual losses of an offer are signalled separately.
  const offered = q.offeredSources && new Set(q.offeredSources);
  const eligible = offered ? rows.filter((row) => offered.has(row.source_id)) : rows;
  const sources = await loadPublishedSources(sql, [
    ...new Set(eligible.map((row) => row.source_id)),
  ]);
  const waiting = eligible.filter((row) => {
    const source = sources.get(row.source_id);
    return source && mayPublish(row, source) && maySend(row, q);
  });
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
  let gap: OutboxPage["gap"];
  for (const row of rows) {
    const source = sources.get(row.source_id);
    const entry =
      offered && !offered.has(row.source_id)
        ? undefined
        : projectEntry(row, source, await snapshotOf(row), q, now);
    // End at the reset itself. Even a filtered miss after it would change
    // the reset cursor on retry without a new withdrawal.
    if (gap && entry !== gap.reason) {
      cut = true;
      break;
    }
    if (typeof entry === "string") {
      gap = { reason: entry, reset: true };
    } else if (entry !== undefined) {
      const size = entryBytes(entry);
      if (size > OUTBOX_PAGE_MAX_ENTRY_BYTES) {
        gap = { reason: "oversize", reset: true };
        withheld.push({
          recordClass: entry.recordClass,
          recordId: entry.recordId ?? "",
          bytes: size,
        });
      } else if (bytes + size > OUTBOX_PAGE_MAX_ENTRY_BYTES) {
        cut = true;
        break;
      } else {
        if (source && entry.operation !== "erase") q.observeSource?.(source);
        orderedItems.push(entry);
        bytes += size;
      }
    }
    frontier = { txid: row.txid, seq: Number(row.seq) };
  }
  if (reset && settledReset && !cut && rows.length < limit) {
    if (!gap) {
      gap = { reason: "restricted", reset: true };
      frontier = reset;
    }
    // The scan stopped before the reset. There can be newer entries behind it.
    cut = true;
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
  if (gap) page.gap = gap;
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
