import { createHash } from "node:crypto";
import reviewed from "./reviewed-feeds.json" with { type: "json" };

/**
 * The review of each acceptance feed's terms and requests, as this release
 * holds them: `reviewed-feeds.json` is generated from the catalogue and read
 * when it changes, and the services this program is released with accept it for
 * a feed the instance never approved. A catalogue that asks for something else
 * is not approved by it.
 */
const REVIEWED: Readonly<Record<string, string>> = reviewed.feeds;

/** The `ingestFeeds` entry that approves an acceptance feed on a new instance. */
export function reviewedEntry(instanceId: string, feedId: string): string {
  const digest = REVIEWED[feedId];
  if (digest === undefined) throw new Error(`${feedId} has no review in reviewed-feeds.json`);
  const bound = createHash("sha256")
    .update([reviewed.version, instanceId, feedId, digest].join("\n"))
    .digest("hex");
  return `${feedId}@${reviewed.version}.0.${bound.slice(0, 20)}`;
}
