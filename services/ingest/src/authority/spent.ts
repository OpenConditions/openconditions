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
  storage?: {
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
