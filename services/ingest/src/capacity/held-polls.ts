import type { CatalogFeed } from "@openconditions/ingest-framework";
import { factsOf, slotOf } from "../domains.js";
import { LARGE_PAYLOAD_BYTES, type ParseGate } from "../pipeline/parse-gate.js";
import type { StorageGuard, Work } from "./guard.js";

/** Closures, hazards and other events go on the longest: they are small, and what people are warned by. */
const workOf = (feed: CatalogFeed): Work =>
  slotOf(feed).kind === "situations" ? "events" : "readings";

/** Why a feed may not be polled now; undefined when it may. */
export function heldPoll(feed: CatalogFeed, guard: StorageGuard): string | undefined {
  const raw = guard.pressure("raw");
  // One that builds on files it keeps on the volume cannot go on without it.
  if (factsOf(feed).retention.acquisition === "disk" && (raw === "full" || raw === "critical")) {
    return `held: the raw volume is ${raw} on room, and its polls keep their files there`;
  }
  return guard.holds(workOf(feed));
}

/**
 * The parse gate of one feed, which lets nothing be decoded and written the
 * instance has no room for: a payload can have waited long for its turn, and a
 * large one is measured against what is left now.
 */
export function guardedGate(gate: ParseGate, guard: StorageGuard, feed: CatalogFeed): ParseGate {
  const work = workOf(feed);
  return {
    run: (bytes, task, label, group) =>
      gate.run(
        bytes,
        async () => {
          if (bytes >= LARGE_PAYLOAD_BYTES) await guard.admit(work, "database", bytes);
          else guard.check(work);
          return task();
        },
        label,
        group,
      ),
  };
}
