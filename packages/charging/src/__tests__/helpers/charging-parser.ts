import type { FeedPayloads, ParseOutput } from "@openconditions/ingest-framework";
import { expect } from "vitest";
import { chargingDomain } from "../../domain.js";
import { catalogFeed, parseContext } from "./charging-feed.js";
import { sealFailures } from "./seal.js";

export function chargingParser(
  format: string,
  feedId: string,
  fetchedAt: string,
  cadenceSec = 300,
) {
  return (payloads: FeedPayloads, at = fetchedAt): ParseOutput => {
    const out = chargingDomain.formats[format]!.parse(
      catalogFeed(feedId),
      payloads,
      parseContext(at, cadenceSec),
    );
    expect(sealFailures([...out.features, ...out.observations, ...out.offers]), feedId).toEqual([]);
    return out;
  };
}
