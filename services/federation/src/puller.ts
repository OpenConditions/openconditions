/**
 * The pull side of peering: following a pinned peer's journal with this
 * instance's own cursor, for a peer whose record asks for it (`pull`). The
 * push is a latency optimization; the pull is complete whatever the push
 * carries (a `priorityOnly` push carries only priority entries) and whether
 * or not it was disabled.
 *
 * Each page is a signed request under this instance's key, so the peer
 * serves its pinned tier's window; the response must carry the peer's
 * signature under a pinned key over the body as received, bound to the very
 * request it answers (its target URI, cursor and filter included). A page lands
 * through the same inbox as a pushed one (`ingestFederatedPage`), which
 * lands a record no newer than the stored copy, or a retraction of a copy
 * already ended, as `stale`: a page that arrives by push and by pull lands
 * once. The cursor (`federation_peer_cursor`) advances to the page's
 * `highWaterMark` only once the page landed, so a failed page is read again
 * and none is skipped. A cursor that has not reached the live tail reads
 * `/peer/backfill`, the catch-up route; the live tail is read from
 * `/peer/outbox`. A page that says the cursor is beyond the peer's window
 * names the peer's archive, which lands first (`importArchive`): a new peer,
 * or one that was away longer than its window, starts from the archive's
 * night and the pages carry the rest.
 *
 * This instance meters nothing of its own pull: it asks for one page, lands
 * it, then asks for the next, and the peer meters those reads against the
 * journal-read budget it gives this instance. A pull of one peer reads pages
 * while the peer has more, for a time slice ({@link PULL_SLICE_MS}), and then
 * yields, saying whether more is left so the caller can come back at once. A
 * peer that answers 429, or 503 with a Retry-After, ends the pull, and the
 * result says how long the peer asked to be left alone.
 *
 * A page larger than this instance accepts ({@link PULL_MAX_PAGE_BYTES}) is
 * asked for again at a quarter of the limit, and the pull keeps the smaller
 * limit; only an entry too large on its own, at a limit of 1, is refused. A
 * conforming peer ends its pages before that size, so this only meets a peer
 * that does not.
 *
 * Every page names the epoch of the peer's journal, which the cursor is kept
 * with. A page of another epoch, or one that says the cursor is ahead of the
 * peer's journal (its database went back), voids the cursor: it goes back to
 * the start, that page is not landed, and the journal is read again from the
 * start, landing what this instance already holds as stale. One such reset
 * is followed per pull and per hour; another is refused as the peer's fault.
 *
 * Neither a journal that started over nor the archive says what the peer
 * ended meanwhile: a record the peer no longer has is in neither. So a reset
 * makes a comparison of this instance's copies with the peer's present state
 * due (`reconcile_due_since`), starting a running one over, and so does a page
 * that says the cursor is beyond the window, unless one is due already or the
 * last one finished within a day; it runs once the pull reached the live tail
 * (reconcile.ts). A peer prunes its journal, so after an absence longer than
 * it keeps entries no page says anything: nothing is left before the window
 * to tell the cursor is beyond it. This instance therefore keeps when a peer
 * last answered a pull (`updated_at` of its cursor), and the first page after
 * {@link PULL_ABSENCE_RECONCILE_MS} without one makes a comparison due the
 * same way.
 */
import { ingestFederatedPage } from "@openconditions/contributions-api/federation/inbox";
import {
  type AnsweredRequest,
  decodeOutboxCursor,
  type InstanceKey,
  isPeerBlocked,
  loadPeerVersions,
  type NonceStore,
  OUTBOX_CURSOR_START,
  OUTBOX_MAX_LIMIT,
  type PeerRecord,
  peerRouteUrl,
  type RecordFilter,
  recordAvailability,
  recordPeerFailure,
  signedPeerRequest,
  verifyPeerResponse,
} from "@openconditions/federation";
import type { Registry } from "@openconditions/model";
import type postgres from "postgres";
import { readArchiveManifest } from "./archive.js";
import { importArchive } from "./archive-import.js";

/** How long one pull of a peer reads pages before it yields to the next peer. */
const PULL_SLICE_MS = 20_000;

/** How long a peer is left alone after it asked to retry later without saying how long. */
const PULL_RETRY_AFTER_DEFAULT_SEC = 60;

export interface PeerExchangeContext {
  registry: Registry;
  localInstanceId: string;
  signingKey: InstanceKey;
  fetchImpl: typeof fetch;
  /** Replay cache of the peers' response signatures. */
  nonceStore: NonceStore;
  /** The clock (ISO 8601), which also measures the time slice. */
  now: () => string;
  /** How long an answer may take; default {@link PULL_PAGE_TIMEOUT_MS}. */
  pageTimeoutMs?: number;
}

export interface PullContext extends PeerExchangeContext {
  /** How long the pull reads pages; default {@link PULL_SLICE_MS}. */
  sliceMs?: number;
  /** Fetches the peer's archive files; default `fetchImpl`. Its size cap must allow them. */
  archiveFetch?: typeof fetch;
}

export interface PullResult {
  pages: number;
  accepted: number;
  stale: number;
  tombstoned: number;
  liveness: number;
  skipped: number;
  /** The cursor the pull reached. */
  cursor: string;
  /** The peer's history before this instance's window lives only in its archive. */
  beyondWindow?: true;
  /** The peer had not answered a pull for longer than {@link PULL_ABSENCE_RECONCILE_MS}. */
  longAbsence?: true;
  /** What the peer's archive landed, when the pull read it. */
  archive?: { accepted: number; stale: number; skipped: number };
  /**
   * The cursor went back to the start because the peer's journal started
   * over: a new epoch, or a cursor ahead of the peer's journal.
   */
  reset?: "epoch" | "ahead";
  /**
   * Whether entries are still to be read: the pull stopped at its time slice,
   * or at a retry-later answer. False once the last page read had no `next`.
   */
  more: boolean;
  /** How long the peer asked not to be asked again, in seconds, when it did. */
  retryAfterSec?: number;
  /** Whether the stored cursor moved in this pull. */
  advanced: boolean;
  /** Why the pull stopped short, when it did. */
  error?: string;
}

/** The query string of a filter, as the peer's outbox reads it. */
export function filterQuery(filter: RecordFilter): URLSearchParams {
  const params = new URLSearchParams();
  if (filter.bbox !== undefined) params.set("bbox", filter.bbox.join(","));
  for (const name of ["classes", "kinds", "domains", "properties", "privacyClasses"] as const) {
    const values = filter[name];
    if (values !== undefined) params.set(name, values.join(","));
  }
  if (filter.minEvidenceTier !== undefined) params.set("minEvidenceTier", filter.minEvidenceTier);
  if (filter.maxAgeSec !== undefined) params.set("maxAgeSec", String(filter.maxAgeSec));
  if (filter.sourceLiveness === true) params.set("sourceLiveness", "true");
  return params;
}

/**
 * How long a peer may go without answering a pull before the next page makes
 * a comparison of this instance's copies due: the widest window a peer serves
 * its journal for (30 days), which is shorter than any peer keeps entries
 * (37 days at least), so no absence falls between the two.
 */
const PULL_ABSENCE_RECONCILE_MS = 30 * 24 * 60 * 60 * 1000;

/** How often the time a peer last answered a pull is written. */
const PULL_ANSWERED_NOTE_MS = 60 * 60 * 1000;

/** The least time between two resets of one peer's cursor that are followed. */
const CURSOR_RESET_MIN_INTERVAL_MS = 60 * 60 * 1000;

/** The longest journal epoch a page may name. */
const MAX_EPOCH_LENGTH = 64;

interface StoredCursor {
  cursor: string;
  /** The epoch of the peer's journal the cursor belongs to; null before the first page. */
  journalEpoch: string | null;
  /** When the cursor was last reset because the peer's journal started over. */
  cursorResetAt: Date | null;
  /** When the peer last answered a pull, to within the hour; null before the first. */
  answeredAt: Date | null;
}

async function readCursor(sql: postgres.Sql, peerId: string): Promise<StoredCursor> {
  const [row] = await sql<
    {
      cursor: string;
      journal_epoch: string | null;
      cursor_reset_at: Date | null;
      updated_at: Date;
    }[]
  >`
    SELECT cursor, journal_epoch, cursor_reset_at, updated_at
      FROM conditions.federation_peer_cursor WHERE peer_instance_id = ${peerId}`;
  return {
    cursor: row?.cursor ?? "0.0",
    journalEpoch: row?.journal_epoch ?? null,
    cursorResetAt: row?.cursor_reset_at ?? null,
    answeredAt: row?.updated_at ?? null,
  };
}

/**
 * Notes that the peer answered a pull now, once the last note is older than
 * {@link PULL_ANSWERED_NOTE_MS}: a pull every 30 seconds writes it once an hour.
 */
async function noteAnswered(sql: postgres.Sql, peerId: string, now: string): Promise<void> {
  const stale = new Date(Date.parse(now) - PULL_ANSWERED_NOTE_MS).toISOString();
  await sql`
    UPDATE conditions.federation_peer_cursor SET updated_at = ${now}
     WHERE peer_instance_id = ${peerId} AND updated_at <= ${stale}`;
}

/**
 * Moves the cursor to `cursor` of the peer's journal `epoch`, never back past
 * one stored meanwhile.
 */
async function storeCursor(
  sql: postgres.Sql,
  peerId: string,
  cursor: string,
  epoch: string,
  now: string,
): Promise<void> {
  await sql`
    INSERT INTO conditions.federation_peer_cursor AS held
      (peer_instance_id, cursor, updated_at, journal_epoch)
    VALUES (${peerId}, ${cursor}, ${now}, ${epoch})
    ON CONFLICT (peer_instance_id) DO UPDATE
      SET cursor = excluded.cursor, updated_at = excluded.updated_at,
          journal_epoch = excluded.journal_epoch
      WHERE (split_part(held.cursor, '.', 1)::numeric, split_part(held.cursor, '.', 2)::numeric)
          < (split_part(excluded.cursor, '.', 1)::numeric,
             split_part(excluded.cursor, '.', 2)::numeric)`;
}

/** Notes the epoch of the peer's journal the cursor belongs to, the cursor left as it is. */
async function adoptEpoch(
  sql: postgres.Sql,
  peerId: string,
  epoch: string,
  now: string,
): Promise<void> {
  await sql`
    INSERT INTO conditions.federation_peer_cursor (peer_instance_id, updated_at, journal_epoch)
    VALUES (${peerId}, ${now}, ${epoch})
    ON CONFLICT (peer_instance_id) DO UPDATE SET journal_epoch = excluded.journal_epoch`;
}

/**
 * Sets the cursor back to the start of the peer's journal `epoch`: the one
 * write that moves it back. A comparison with the peer's state becomes due,
 * from the start, even when one was running.
 */
async function resetCursor(
  sql: postgres.Sql,
  peerId: string,
  epoch: string,
  now: string,
): Promise<void> {
  await sql`
    INSERT INTO conditions.federation_peer_cursor
      (peer_instance_id, cursor, updated_at, journal_epoch, cursor_reset_at, reconcile_due_since)
    VALUES (${peerId}, '0.0', ${now}, ${epoch}, ${now}, ${now})
    ON CONFLICT (peer_instance_id) DO UPDATE
      SET cursor = '0.0', updated_at = excluded.updated_at,
          journal_epoch = excluded.journal_epoch, cursor_reset_at = excluded.cursor_reset_at,
          reconcile_due_since = excluded.reconcile_due_since,
          reconcile_class = NULL, reconcile_after = NULL`;
}

/**
 * Makes a comparison with the peer's state due because a page said the
 * cursor is beyond the peer's window: only when none is due already (a
 * running one is never restarted for this; only a cursor reset does that)
 * and the last one finished more than {@link ARCHIVE_RELAND_MS} ago, or
 * never. A publisher that keeps saying so for the same stretch of its
 * journal therefore costs one comparison a day at most.
 */
async function markReconcileDue(sql: postgres.Sql, peerId: string, now: string): Promise<void> {
  const settledBefore = new Date(Date.parse(now) - ARCHIVE_RELAND_MS).toISOString();
  await sql`
    INSERT INTO conditions.federation_peer_cursor AS held
      (peer_instance_id, updated_at, reconcile_due_since)
    VALUES (${peerId}, ${now}, ${now})
    ON CONFLICT (peer_instance_id) DO UPDATE
      SET reconcile_due_since = excluded.reconcile_due_since,
          reconcile_class = NULL, reconcile_after = NULL
      WHERE held.reconcile_due_since IS NULL
        AND (held.reconciled_at IS NULL OR held.reconciled_at <= ${settledBefore})`;
}

/** The least time between two archives of one peer landed here. */
const ARCHIVE_RELAND_MS = 24 * 60 * 60 * 1000;

/**
 * Whether the peer's archive of `builtAt` is to land: one no newer than the
 * last landed is not, nor any within {@link ARCHIVE_RELAND_MS} of it, however
 * often the peer's pages name one.
 */
async function archiveDue(
  sql: postgres.Sql,
  peerId: string,
  builtAt: string,
  now: string,
): Promise<boolean> {
  const [row] = await sql<{ archive_built_at: Date | null; archive_landed_at: Date | null }[]>`
    SELECT archive_built_at, archive_landed_at FROM conditions.federation_peer_cursor
     WHERE peer_instance_id = ${peerId}`;
  if (row?.archive_built_at == null || row.archive_landed_at == null) return true;
  return (
    row.archive_built_at.getTime() < Date.parse(builtAt) &&
    row.archive_landed_at.getTime() <= Date.parse(now) - ARCHIVE_RELAND_MS
  );
}

/** Notes that the peer's archive of `builtAt` landed whole. */
async function noteArchiveLanded(
  sql: postgres.Sql,
  peerId: string,
  builtAt: string,
  now: string,
): Promise<void> {
  await sql`
    INSERT INTO conditions.federation_peer_cursor
      (peer_instance_id, updated_at, archive_built_at, archive_landed_at)
    VALUES (${peerId}, ${now}, ${builtAt}, ${now})
    ON CONFLICT (peer_instance_id) DO UPDATE
      SET archive_built_at = excluded.archive_built_at,
          archive_landed_at = excluded.archive_landed_at`;
}

/** Whether the cursor `b` is past `a` in the journal's `(txid, seq)` order. */
function after(a: string, b: string): boolean {
  const x = decodeOutboxCursor(a) ?? OUTBOX_CURSOR_START;
  const y = decodeOutboxCursor(b);
  if (y === null) return false;
  const tx = BigInt(x.txid);
  const ty = BigInt(y.txid);
  return ty > tx || (ty === tx && y.seq > x.seq);
}

/** A page larger than this many bytes is refused, as the inbox refuses a pushed one. */
export const PULL_MAX_PAGE_BYTES = 1_048_576;

/** The most entries a pull asks for in one page: the most a peer serves in one. */
export const PULL_PAGE_LIMIT = OUTBOX_MAX_LIMIT;

/** How long a page may take to arrive, its body included. */
export const PULL_PAGE_TIMEOUT_MS = 60_000;

export class PageTooLarge extends Error {}

/** Reads a body of at most `max` bytes, cancelling the stream past it. */
export async function readCapped(res: Response, max: number): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = res.body?.getReader();
  if (reader === undefined) return new Uint8Array();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel().catch(() => {});
      throw new PageTooLarge(`the page is larger than ${max} bytes`);
    }
    chunks.push(value);
  }
  return new Uint8Array(Buffer.concat(chunks));
}

/**
 * How long a peer that answered `res` asked not to be asked again, in
 * seconds: for a 429, or a 503 with a Retry-After, the header's seconds when
 * readable and positive, else {@link PULL_RETRY_AFTER_DEFAULT_SEC}; undefined
 * for any other answer.
 */
export function retryAfterOf(res: Response): number | undefined {
  const header = res.headers.get("retry-after");
  if (res.status !== 429 && !(res.status === 503 && header !== null)) return undefined;
  const asked = Number(header);
  return header !== null && Number.isFinite(asked) && asked > 0
    ? asked
    : PULL_RETRY_AFTER_DEFAULT_SEC;
}

/** The `(txid, seq)` cursor of an entry, or null for one without a usable one. */
function entryCursor(item: unknown): string | null {
  if (item === null || typeof item !== "object") return null;
  const { txid, seq } = item as { txid?: unknown; seq?: unknown };
  if (typeof txid !== "string" || typeof seq !== "number") return null;
  const cursor = `${txid}.${seq}`;
  return decodeOutboxCursor(cursor) === null ? null : cursor;
}

/**
 * Reads and lands what is new in `peer`'s journal for a time slice; never
 * throws for the peer's answers. A page passes what a pushed page passes: the
 * peer is not blocked here, the page carries the peer's signature under a
 * pinned key, its size stays within a push's and its entry count within the
 * limit asked for, and each record is admitted by the same inbox. Its entries
 * must lie after the cursor asked for and up to the page's own high-water
 * mark, so a replayed or forged page cannot move the cursor anywhere else; a
 * page that moves it nowhere ends the pull.
 */
export async function pullPeer(
  sql: postgres.Sql,
  peer: PeerRecord & { pull: { filter: RecordFilter } },
  ctx: PullContext,
): Promise<PullResult> {
  const stored = await readCursor(sql, peer.instanceId);
  const result: PullResult = {
    pages: 0,
    accepted: 0,
    stale: 0,
    tombstoned: 0,
    liveness: 0,
    skipped: 0,
    cursor: stored.cursor,
    more: false,
    advanced: false,
  };
  if (await isPeerBlocked(sql, peer.instanceId)) {
    return { ...result, error: "the peer is blocked here" };
  }
  const peerVersions = await loadPeerVersions(sql, peer.instanceId);
  if (peerVersions === undefined) {
    return { ...result, error: "the peer's capabilities are not yet verified" };
  }
  const refuse = async (failure: "signature" | "schema", error: string) => {
    await recordPeerFailure(sql, peer.instanceId, failure, ctx.now());
    return { ...result, error };
  };
  const query = filterQuery(peer.pull.filter);
  // Lowered for the rest of the pull when a page arrives too large.
  let limit = PULL_PAGE_LIMIT;
  let catchingUp = result.cursor === "0.0";
  let answered = false;
  const started = Date.parse(ctx.now());
  for (;;) {
    if (Date.parse(ctx.now()) - started >= (ctx.sliceMs ?? PULL_SLICE_MS)) {
      result.more = true;
      break;
    }
    query.set("limit", String(limit));
    query.set("after", result.cursor);
    const url = `${peerRouteUrl(peer, catchingUp ? "/peer/backfill" : "/peer/outbox")}?${query}`;
    const signal = AbortSignal.timeout(ctx.pageTimeoutMs ?? PULL_PAGE_TIMEOUT_MS);
    let res: Response;
    let sent: AnsweredRequest;
    let body: Uint8Array;
    try {
      ({ response: res, request: sent } = await signedPeerRequest(
        ctx.fetchImpl,
        ctx.signingKey,
        "GET",
        url,
        undefined,
        signal,
      ));
      body = await readCapped(res, PULL_MAX_PAGE_BYTES);
    } catch (err) {
      if (err instanceof PageTooLarge) {
        if (limit === 1) {
          return refuse("schema", `a single entry is larger than ${PULL_MAX_PAGE_BYTES} bytes`);
        }
        limit = Math.max(1, Math.floor(limit / 4));
        continue;
      }
      await recordAvailability(sql, peer.instanceId, false, ctx.now());
      return { ...result, error: `the peer could not be reached: ${String(err)}` };
    }
    if (res.status === 429 || res.status === 503) {
      const retryAfterSec = retryAfterOf(res);
      return {
        ...result,
        more: true,
        ...(retryAfterSec !== undefined ? { retryAfterSec } : {}),
        error: `the peer asked to retry later (${res.status})`,
      };
    }
    if (res.status !== 200) {
      await recordAvailability(sql, peer.instanceId, false, ctx.now());
      return { ...result, error: `the peer answered ${res.status}` };
    }
    const signed = { status: 200, headers: res.headers, body };
    if (!(await verifyPeerResponse(peer, signed, sent, ctx.nonceStore))) {
      return refuse("signature", "the page does not carry the peer's signature");
    }
    let page: null | {
      highWaterMark?: unknown;
      epoch?: unknown;
      cursorAhead?: unknown;
      next?: unknown;
      beyondWindow?: unknown;
      archive?: unknown;
      orderedItems?: unknown;
    };
    try {
      page = JSON.parse(Buffer.from(body).toString("utf8")) as typeof page;
    } catch {
      return refuse("schema", "the page is not JSON");
    }
    if (page === null || typeof page !== "object" || Array.isArray(page)) {
      return refuse("schema", "the page carries no cursor or no entries");
    }
    const frontier = typeof page.highWaterMark === "string" ? page.highWaterMark : "";
    if (decodeOutboxCursor(frontier) === null || !Array.isArray(page.orderedItems)) {
      return refuse("schema", "the page carries no cursor or no entries");
    }
    const items = page.orderedItems as unknown[];
    if (items.length > limit) {
      return refuse("schema", `the page holds more than ${limit} entries`);
    }
    const epoch = page.epoch;
    if (typeof epoch !== "string" || epoch.length === 0 || epoch.length > MAX_EPOCH_LENGTH) {
      return refuse("schema", "the page names no journal epoch");
    }
    const ahead = page.cursorAhead === true;
    const otherEpoch = stored.journalEpoch !== null && stored.journalEpoch !== epoch;
    if (ahead || otherEpoch) {
      if (result.cursor === "0.0" && ahead) {
        return refuse("schema", "the page says the start of the journal is ahead of it");
      }
      if (result.cursor !== "0.0") {
        // The cursor belongs to a history the peer's journal no longer has.
        if (result.reset !== undefined) {
          return refuse("schema", "the peer's journal restarted again within this pull");
        }
        const nowMs = Date.parse(ctx.now());
        if (
          stored.cursorResetAt !== null &&
          nowMs - stored.cursorResetAt.getTime() < CURSOR_RESET_MIN_INTERVAL_MS
        ) {
          return refuse("schema", "the peer's journal restarted again within the hour");
        }
        await resetCursor(sql, peer.instanceId, epoch, ctx.now());
        result.advanced = true;
        stored.journalEpoch = epoch;
        stored.cursorResetAt = new Date(nowMs);
        result.cursor = "0.0";
        result.reset = otherEpoch ? "epoch" : "ahead";
        catchingUp = true;
        continue;
      }
    }
    if (stored.journalEpoch !== epoch) {
      // The first page of the peer's journal, or a start cursor of a new epoch.
      await adoptEpoch(sql, peer.instanceId, epoch, ctx.now());
      stored.journalEpoch = epoch;
    }
    const inWindow = (item: unknown) => {
      const at = entryCursor(item);
      return at !== null && after(result.cursor, at) && !after(frontier, at);
    };
    if (after(frontier, result.cursor) || !items.every(inWindow)) {
      return refuse("schema", "the page's entries lie outside the cursor it was asked for");
    }
    if (page.beyondWindow === true && result.beyondWindow === undefined) {
      result.beyondWindow = true;
      await markReconcileDue(sql, peer.instanceId, ctx.now());
    }
    if (!answered) {
      // The first page of this pull the peer signed for this cursor.
      answered = true;
      if (
        stored.answeredAt !== null &&
        Date.parse(ctx.now()) - stored.answeredAt.getTime() >= PULL_ABSENCE_RECONCILE_MS
      ) {
        // Away longer than the peer keeps its journal: what it ended meanwhile is in no page.
        result.longAbsence = true;
        await markReconcileDue(sql, peer.instanceId, ctx.now());
      }
      await noteAnswered(sql, peer.instanceId, ctx.now());
    }
    // What the window no longer holds lands from the archive first; the
    // pages after it carry what changed since.
    const manifest =
      page.beyondWindow === true && page.archive !== undefined && result.archive === undefined
        ? readArchiveManifest(page.archive)
        : undefined;
    if (manifest === null) return refuse("schema", "the page names a malformed archive");
    if (
      manifest !== undefined &&
      (await archiveDue(sql, peer.instanceId, manifest.builtAt, ctx.now()))
    ) {
      const imported = await importArchive(sql, peer, manifest, {
        registry: ctx.registry,
        localInstanceId: ctx.localInstanceId,
        peerVersions,
        fetchImpl: ctx.archiveFetch ?? ctx.fetchImpl,
        now: ctx.now,
      });
      if (!imported.ok) {
        return imported.forged === true
          ? refuse("signature", imported.error)
          : { ...result, error: imported.error };
      }
      const { ok: _ok, ...archived } = imported;
      result.archive = archived;
      result.accepted += archived.accepted;
      result.stale += archived.stale;
      result.skipped += archived.skipped;
      if (archived.skipped > 0) {
        await recordPeerFailure(sql, peer.instanceId, "schema", ctx.now(), archived.skipped);
      }
      await noteArchiveLanded(sql, peer.instanceId, manifest.builtAt, ctx.now());
    }
    const landed = await ingestFederatedPage(sql, page, {
      registry: ctx.registry,
      localInstanceId: ctx.localInstanceId,
      peerInstanceId: peer.instanceId,
      peerVersions,
      now: ctx.now(),
    });
    result.pages += 1;
    result.accepted += landed.accepted;
    result.stale += landed.stale;
    result.tombstoned += landed.tombstoned;
    result.liveness += landed.liveness;
    result.skipped += landed.skipped.length;
    if (landed.skipped.length > 0) {
      await recordPeerFailure(sql, peer.instanceId, "schema", ctx.now(), landed.skipped.length);
    }
    if (!after(result.cursor, frontier)) break;
    await storeCursor(sql, peer.instanceId, frontier, epoch, ctx.now());
    result.cursor = frontier;
    result.advanced = true;
    if (page.next === undefined) break;
    catchingUp = true;
  }
  await recordAvailability(sql, peer.instanceId, true, ctx.now());
  return result;
}
