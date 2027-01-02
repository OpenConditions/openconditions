import type { ReleaseManifest } from "@openconditions/importer-contract";
import { z } from "zod";
import type { Bundle } from "../src/releases/bundle.js";

/** Signed alongside the targets, so withdrawing the latest manifest cannot erase the baseline. */
export const IDENTITIES = "openconditions-identities";
const inventory = z.strictObject({
  sequence: z.int().nonnegative(),
  feed: z.array(z.string()),
  slot: z.array(z.string()),
});

export function previousIdentities(previous: Bundle | undefined) {
  if (!previous) return { sequence: 0, feed: [], slot: [] };
  const targets = previous.metadata.get("targets.json");
  if (!targets) throw new Error("the previous publication has no signed targets");
  return inventory.parse(JSON.parse(targets.toString("utf8")).signed[IDENTITIES]);
}

/** Both review and signing receive the preceding publication after its signatures and standing are checked. */
export function checkRetirements(before: z.infer<typeof inventory>, manifest: ReleaseManifest) {
  // A stale agreement without a reader cannot mask the disappearance of a slot.
  const offered = manifest.artifacts.flatMap(({ slots, auxiliary }) => [
    ...slots.map((s) => s.slot),
    ...(auxiliary ?? []),
  ]);
  const next = {
    sequence: manifest.sequence,
    feed: manifest.feedIds,
    slot: [...new Set(offered)].sort(),
  };
  for (const kind of ["feed", "slot"] as const) {
    const current = new Set(next[kind]);
    const missing = new Set(before[kind].filter((id) => !current.has(id)));
    for (const entry of manifest.retirements) {
      if (entry.kind !== kind) continue;
      if (!missing.delete(entry.id))
        throw new Error(`unexpected retirement of ${kind} ${entry.id}`);
      if (entry.replacement !== undefined && !current.has(entry.replacement))
        throw new Error(`no replacement ${kind} ${entry.replacement} for ${entry.id}`);
    }
    if (missing.size) throw new Error(`missing ${kind} retirement for ${[...missing].join(", ")}`);
  }
  return next;
}
