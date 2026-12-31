import type { CatalogFeed, FetchFn } from "./catalog/types.js";
import { abortable, fetchOne } from "./fetch-transport.js";
import type { FetchState } from "./fetch-types.js";

/** One answer of a planned role: its body, digest and headers, and whether it changed. */
export type PlannedFetch = Awaited<ReturnType<typeof fetchOne>>;

/** What a planned acquisition of a role is given to make its requests with. */
export interface PlannedTransport {
  /**
   * Fetches one URL of the feed's own publisher, conditionally where an
   * accepted poll had its answer. No redirect is followed. Throws once the
   * role's time is spent.
   */
  request(url: string): Promise<PlannedFetch>;
  /** Keeps the validators of `urls` alone, once what they answered is published. */
  accept(urls: readonly string[]): void;
  signal: AbortSignal;
}

/**
 * Lends a planned acquisition of one role the feed's fetch, authorized and
 * paced, for `timeoutSec` in all. The validators it sends and receives are
 * staged: a failed or refused poll leaves the last accepted ones standing.
 */
export async function withPlannedTransport<T>(
  opts: {
    feed: CatalogFeed;
    role: string;
    state: FetchState;
    fetchFn: FetchFn;
    redact: (s: string) => string;
    /** What a spent deadline calls the publisher. */
    name: string;
    timeoutSec: number;
    signal?: AbortSignal | undefined;
  },
  acquire: (transport: PlannedTransport) => Promise<T>,
): Promise<T> {
  const { feed, role, state, fetchFn, redact, name, timeoutSec, signal: caller } = opts;
  const prefix = `${feed.id}#${role}\0`;
  const staged: FetchState | undefined =
    feed.rawRetention === "none"
      ? undefined
      : {
          ...state,
          conditional: new Map(
            [...state.conditional]
              .filter(([key]) => key.startsWith(prefix))
              .map(([key, value]) => [key.slice(prefix.length), value]),
          ),
        };
  const deadline = Date.now() + timeoutSec * 1000;
  const controller = new AbortController();
  const signal = caller ? AbortSignal.any([controller.signal, caller]) : controller.signal;
  const spent = new Error(`${name}: acquisition time budget exceeded`);
  const timer = setTimeout(() => controller.abort(spent), timeoutSec * 1000).unref();
  const check = () => {
    if (Date.now() >= deadline) controller.abort(spent);
    signal.throwIfAborted();
  };
  try {
    return await acquire({
      signal,
      async request(url) {
        check();
        const answer = await abortable(
          fetchOne(url, fetchFn, { redirect: "error", signal }, staged, true, redact),
          signal,
        );
        check();
        return answer;
      },
      accept(urls) {
        if (!staged) return;
        for (const key of state.conditional.keys())
          if (key.startsWith(prefix)) state.conditional.delete(key);
        for (const url of urls) {
          const value = staged.conditional.get(url);
          if (value) state.conditional.set(prefix + url, value);
        }
      },
    });
  } finally {
    clearTimeout(timer);
    controller.abort(spent);
  }
}
