import type { RoadFeed } from "./feed-schema.js";
import { type DescribedFeed, feedToSourceDescriptor } from "./feeds.js";
import type { FlowBaseline, FlowOutput } from "./flow-output.js";
import { enrichDrafts } from "./sites/enrich.js";

/**
 * Applies stored free-flow baselines, keyed by subject key
 * (`feature:<featureId>`), to the site speeds a poll left unclassified (no
 * stated level of service, no free-flow speed of the feed's own): the
 * reading's baseline gains the free-flow speed, its method, the ratio and the
 * level the ratio gives, and a level of queuing or worse drafts a derived
 * congestion situation. Returns the enriched output; the input is not changed.
 */
export function enrichReadings(
  feed: DescribedFeed & Pick<RoadFeed, "format">,
  output: FlowOutput,
  baselines: ReadonlyMap<string, FlowBaseline>,
): FlowOutput {
  return enrichDrafts(output, baselines, {
    source: feedToSourceDescriptor(feed),
    format: feed.format,
  });
}
