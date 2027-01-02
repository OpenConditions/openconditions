import type { AcquisitionDescriptor } from "@openconditions/importer-contract";
import { AcquisitionPort } from "./acquisition-port.js";
import { type FeedAnswers, roleAnswers } from "./answer-stores.js";
import type { CatalogFeed, FetchFn } from "./catalog/types.js";
import type { FetchState } from "./fetch-types.js";

/** Runs `work` for `seconds` at most, waits included, and not past its caller. */
export async function withinTime<T>(
  { name, timeoutSec }: Pick<AcquisitionDescriptor, "name" | "timeoutSec">,
  caller: AbortSignal | undefined,
  work: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  const spent = new Error(`${name}: acquisition time budget exceeded`);
  const deadline = Date.now() + timeoutSec * 1000;
  const timer = setTimeout(() => controller.abort(spent), timeoutSec * 1000).unref();
  const signal = caller ? AbortSignal.any([controller.signal, caller]) : controller.signal;
  try {
    const result = await work(signal);
    // A timer that is late all the same does not make the time longer.
    if (Date.now() >= deadline) throw spent;
    return result;
  } finally {
    clearTimeout(timer);
    controller.abort(spent);
  }
}

/** What a planned acquisition of one role is given: its feed's own fetch and memory. */
export interface PlannedContext {
  feed: CatalogFeed;
  role: string;
  state: FetchState;
  /** Authorized and paced. */
  fetchFn: FetchFn;
  redact: (s: string) => string;
  /** Epoch ms of the poll. */
  at: number;
  signal?: AbortSignal | undefined;
}

/**
 * Lends a planned acquisition of one role a port over the feed's fetch, for the
 * time its slot allows. No redirect is followed. A feed whose bodies may not be
 * kept has no store, so nothing of it is asked for conditionally.
 */
export function withPlannedPort<T>(
  { feed, role, state, fetchFn, redact, at, signal }: PlannedContext,
  limits: AcquisitionDescriptor,
  acquire: (
    port: AcquisitionPort,
    store: FeedAnswers | undefined,
    signal: AbortSignal,
  ) => Promise<T>,
): Promise<T> {
  return withinTime(limits, signal, (within) => {
    const store =
      feed.rawRetention === "none" ? undefined : roleAnswers(state, `${feed.id}#${role}\0`);
    const port = new AcquisitionPort({
      limits,
      fetch: (input, init) => fetchFn(input, { ...init, redirect: "error" }),
      signal: within,
      now: () => at,
      store,
      redact,
    });
    return acquire(port, store, within);
  });
}
