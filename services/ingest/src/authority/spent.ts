import type postgres from "postgres";
import type { AttemptTerminal, WorkPermit } from "./permit.js";

/**
 * What one piece of admitted work took so far, in memory: it is stored by the
 * statement that closes its attempt and by nothing else, so measuring costs no
 * write of its own.
 */
export interface Spent {
  /** Requests sent: pages, redirects, tokens and retries included. */
  requests: number;
  receivedBytes: number;
  /** An answer came through a client that does not say how large it was. */
  unmeasured: boolean;
  /** Where the write-ahead log stood when its publication began. */
  walFrom: string | null;
  slow?: Record<string, SlowTransfer>;
  storage?: {
    /** A cold trial needs a body at each due URL, even where an old validator remains. */
    forceBody: boolean;
    counters(): Promise<{ cpuMs?: number; peakMemoryBytes?: number }>;
    dispatch(): void;
    prepare(decodedBytes: number, overhead: number): Promise<void>;
    hold(tx: postgres.TransactionSql, batchBytes?: number): Promise<void>;
    finish(
      tx: postgres.TransactionSql,
      terminal: AttemptTerminal,
      complete: boolean,
    ): Promise<void>;
  };
}

const spent = new WeakMap<WorkPermit, Spent>();

export function spentBy(permit: WorkPermit): Spent {
  const known = spent.get(permit);
  if (known !== undefined) return known;
  const fresh: Spent = { requests: 0, receivedBytes: 0, unmeasured: false, walFrom: null };
  spent.set(permit, fresh);
  return fresh;
}

/** One slower endpoint, including every page, token and retry made while loading it. */
interface SlowTransfer {
  cadenceSec: number;
  requests: number;
  bytes: number;
}

export interface Transfers {
  fastBytes: number;
  fastRequests: number;
  slow: Record<string, SlowTransfer>;
}

/** Roles run in sequence. Leave a failed role on the fast cadence because it remains due. */
export function beginTransfer(spent: Spent, role: string, cadenceSec: number) {
  const { requests, receivedBytes } = spent;
  return () => {
    if (spent.requests === requests) return;
    spent.slow ??= {};
    spent.slow[role] = {
      cadenceSec,
      requests: spent.requests - requests,
      bytes: spent.receivedBytes - receivedBytes,
    };
  };
}

export function transfersOf({ slow = {}, requests, receivedBytes }: Spent): Transfers {
  for (const part of Object.values(slow)) {
    requests -= part.requests;
    receivedBytes -= part.bytes;
  }
  return { fastBytes: receivedBytes, fastRequests: requests, slow };
}
