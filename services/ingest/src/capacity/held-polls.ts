import type { CatalogFeed } from "@openconditions/ingest-framework";
import { factsOf, slotOf } from "../domains.js";
import type { Weight } from "../importers/work-turn.js";
import type { StorageGuard, Work } from "./guard.js";

/** Closures, hazards and other events go on the longest: they are small, and what people are warned by. */
const workOf = (feed: CatalogFeed): Work =>
  slotOf(feed).kind === "situations" ? "events" : "readings";

/**
 * Why a feed may not be polled now; undefined when it may. `bytes` is what its
 * last poll fetched and had no room for: it is not fetched again before it fits.
 */
export function heldPoll(feed: CatalogFeed, guard: StorageGuard, bytes = 0): string | undefined {
  const raw = guard.pressure("raw");
  // One that builds on files it keeps on the volume cannot go on without it.
  if (factsOf(feed).retention.acquisition === "disk" && (raw === "full" || raw === "critical")) {
    return `held: the raw volume is ${raw} on room, and its polls keep their files there`;
  }
  return guard.holds(workOf(feed)) ?? (bytes > 0 ? guard.lacks("database", bytes) : undefined);
}

/**
 * Lets a feed's poll decode only what the instance has room to write: a payload
 * can have waited long for its turn, and a large one is measured against what
 * is left now. Throws {@link NoRoom}.
 */
export const decodeRoom =
  (guard: StorageGuard, feed: CatalogFeed) =>
  async ({ bytes, large }: Weight): Promise<void> => {
    if (large) await guard.admit(workOf(feed), "database", bytes);
    else guard.check(workOf(feed));
  };
