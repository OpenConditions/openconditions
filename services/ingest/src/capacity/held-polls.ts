import type { CatalogFeed } from "@openconditions/ingest-framework";
import { factsOf, slotOf } from "../domains.js";
import type { StorageGuard, Work } from "./guard.js";
import type { Hold } from "./reservations.js";
import { largeSource } from "./sizing.js";

/** Closures, hazards and other events go on the longest: they are small, and what people are warned by. */
export const workOf = (feed: CatalogFeed): Extract<Work, "events" | "readings"> =>
  slotOf(feed).kind === "situations" ? "events" : "readings";

/**
 * Why a feed may not be polled now; undefined when it may. `bytes` is what its
 * last poll fetched and had no room for: it is not fetched again before it fits.
 */
export function heldPoll(feed: CatalogFeed, guard: StorageGuard, bytes = 0): Hold | undefined {
  const raw = guard.pressure("raw");
  // One that builds on files it keeps on the volume cannot go on without it.
  if (factsOf(feed).retention.acquisition === "disk" && (raw === "full" || raw === "critical")) {
    return {
      reason: "no_room",
      message: `held: the raw volume is ${raw} on room, and its polls keep their files there`,
    };
  }
  return (
    guard.holds(workOf(feed)) ??
    (largeSource(feed) ? guard.holds("bulk") : undefined) ??
    (bytes > 0 ? guard.lacks("database", bytes, workOf(feed)) : undefined)
  );
}
