/**
 * What the open event streams may take of this instance, all together and each
 * peer. A stream is a page a peer asks for again and again, so its pages go
 * through the lane of every other page and count against the peer's page
 * budget. That nothing is new costs no page: one look at the journal answers
 * for every stream.
 */
import {
  decodeOutboxCursor,
  OUTBOX_CURSOR_START,
  type OutboxCursor,
  type OutboxPage,
  type RateLimiter,
} from "@openconditions/federation";
import type postgres from "postgres";
import type { PageLane } from "./page-lane.js";

/** Streams one peer has open at once, and all of them. */
export const STREAMS_PER_PEER = 4;
export const STREAMS_AT_ONCE = 64;

/** How long one look at the journal answers for. */
const LOOK_MS = 1000;

const isPast = (a: OutboxCursor, b: OutboxCursor): boolean => {
  const [ta, tb] = [BigInt(a.txid), BigInt(b.txid)];
  return ta > tb || (ta === tb && a.seq > b.seq);
};

interface StreamReader {
  peerId: string;
  tier: 0 | 1 | 2;
  after: string;
  resetXid?: string | undefined;
}

export class JournalStreams {
  readonly #open = new Map<string, number>();
  #total = 0;
  /** Until when a peer's streams read nothing, having used up its pages (epoch ms). */
  readonly #spent = new Map<string, number>();
  #look: { at: number; last: Promise<OutboxCursor> } | undefined;

  constructor(
    readonly deps: {
      sql: postgres.Sql;
      lane: PageLane;
      rateLimiter: RateLimiter;
      now: () => string;
      perPeer?: number;
      atOnce?: number;
    },
  ) {}

  /** Takes a place for a stream of the peer; undefined when it or everyone has as many as may be. */
  enter(peerId: string): (() => void) | undefined {
    const { perPeer = STREAMS_PER_PEER, atOnce = STREAMS_AT_ONCE } = this.deps;
    const held = this.#open.get(peerId) ?? 0;
    if (held >= perPeer || this.#total >= atOnce) return undefined;
    this.#open.set(peerId, held + 1);
    this.#total += 1;
    let left = false;
    return () => {
      if (left) return;
      left = true;
      this.#total -= 1;
      const rest = (this.#open.get(peerId) ?? 1) - 1;
      if (rest > 0) this.#open.set(peerId, rest);
      else this.#open.delete(peerId);
    };
  }

  /**
   * Reads a stream's next page in the peer's turn, if the journal went on since
   * `after` and the peer has a page left; undefined when there is none to read now.
   */
  async read(
    { peerId, tier, after, resetXid }: StreamReader,
    page: () => Promise<OutboxPage>,
  ): Promise<OutboxPage | undefined> {
    const now = Date.parse(this.deps.now());
    if ((this.#spent.get(peerId) ?? 0) > now) return undefined;
    const cursor = decodeOutboxCursor(after) ?? OUTBOX_CURSOR_START;
    // Narrowing the offer can require a reset even on a quiet journal.
    if (
      !(resetXid && BigInt(resetXid) > BigInt(cursor.txid)) &&
      !isPast(await this.#last(), cursor)
    ) {
      return undefined;
    }
    const rate = this.deps.rateLimiter.check(peerId, "read", tier, 1, now);
    if (!rate.ok) {
      // Its streams wait together: each asking again would count as not waiting.
      this.#spent.set(peerId, now + (rate.retryAfterSec ?? 60) * 1000);
      return undefined;
    }
    this.#spent.delete(peerId);
    return this.deps.lane.run(peerId, page);
  }

  /** The last entry of the journal that no open transaction can come before. */
  #last(): Promise<OutboxCursor> {
    const at = performance.now();
    if (this.#look === undefined || at - this.#look.at >= LOOK_MS) {
      const last = this.deps.sql<{ txid: string; seq: string }[]>`
        SELECT o.txid::text AS txid, o.seq::text AS seq FROM conditions.federation_outbox o
         WHERE o.txid < pg_snapshot_xmin(pg_current_snapshot())
         ORDER BY o.txid DESC, o.seq DESC LIMIT 1`.then(([row]) =>
        row === undefined ? OUTBOX_CURSOR_START : { txid: row.txid, seq: Number(row.seq) },
      );
      last.catch(() => {
        this.#look = undefined;
      });
      this.#look = { at, last };
    }
    return this.#look.last;
  }
}
