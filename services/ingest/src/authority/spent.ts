import type { CatalogFeed } from "@openconditions/ingest-framework";
import type postgres from "postgres";
import { answerKeys } from "../acquisition/execution.js";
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
  byRole?: Record<string, RoleTransfer>;
  /** Its scheduled endpoints that answered; see {@link EndpointAnswers}. */
  answers?: EndpointAnswers;
  storage?: {
    /** A cold trial needs a body at each due URL, even where an old validator remains. */
    forceBody: boolean;
    counters(): Promise<{ cpuMs?: number; peakMemoryBytes?: number; raisedMemory?: true }>;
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

/**
 * The endpoints of a scheduled poll that answered, each by its durable key. They are
 * accepted with their poll, "not modified" included: what it confirms is only recorded then.
 */
export interface EndpointAnswers {
  keys: string[];
  /** A bulletin or a session publishes in parts: one of them accepts its answers. */
  inParts?: true;
}

const spent = new WeakMap<WorkPermit, Spent>();

export function spentBy(permit: WorkPermit): Spent {
  const known = spent.get(permit);
  if (known !== undefined) return known;
  const fresh: Spent = { requests: 0, receivedBytes: 0, unmeasured: false, walFrom: null };
  spent.set(permit, fresh);
  return fresh;
}

/** One endpoint, including every page, token and retry made while loading it. */
export interface RoleTransfer {
  /** The same resource, representation and account as the retained answer. */
  key: string;
  cadenceSec: number;
  requests: number;
  bytes: number;
}

export interface Transfers {
  commonBytes: number;
  commonRequests: number;
  byRole: Record<string, RoleTransfer>;
}

/** Roles run in sequence. Leave a failed role on the fast cadence because it remains due. */
export function beginTransfer(spent: Spent, feed: CatalogFeed, role: string) {
  const { requests, receivedBytes } = spent;
  return () => {
    const key = answerKeys(feed)[role];
    if (!key || spent.requests === requests) return;
    spent.byRole ??= Object.create(null) as Transfers["byRole"];
    spent.byRole[role] = {
      key,
      cadenceSec: feed.endpoints[role]?.cadenceSec ?? feed.cadenceSec,
      requests: spent.requests - requests,
      bytes: spent.receivedBytes - receivedBytes,
    };
  };
}

export function transfersOf({ byRole = {}, requests, receivedBytes }: Spent): Transfers {
  for (const part of Object.values(byRole)) {
    requests -= part.requests;
    receivedBytes -= part.bytes;
  }
  return { commonBytes: receivedBytes, commonRequests: requests, byRole };
}
