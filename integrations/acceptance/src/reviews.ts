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

/** The review that approves an acceptance feed on a new instance. */
function reviewFor(instanceId: string, feedId: string): string {
  const digest = REVIEWED[feedId];
  if (digest === undefined) throw new Error(`${feedId} has no review in reviewed-feeds.json`);
  const bound = createHash("sha256")
    .update([reviewed.version, instanceId, feedId, digest].join("\n"))
    .digest("hex");
  return `${reviewed.version}.0.${bound.slice(0, 20)}`;
}

/** The configuration that selects the feeds and approves what was reviewed of them. */
export const reviewedConfiguration = (instanceId: string, feedIds: readonly string[]) => ({
  format: "openconditions-configuration/1",
  instance: instanceId,
  feeds: Object.fromEntries(feedIds.map((id) => [id, { review: reviewFor(instanceId, id) }])),
});
