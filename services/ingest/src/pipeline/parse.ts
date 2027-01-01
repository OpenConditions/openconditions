import { type CatalogFeed, NO_CREDENTIALS } from "@openconditions/ingest-framework";
import { type DecodeResult, decode } from "../importers/decode.js";
import { importers } from "../importers/installed.js";
import type { ImporterRunner } from "../importers/runner.js";
import { endpointUrls, plainPayloads } from "./facts.js";

/**
 * One archived or freshly fetched snapshot of a feed's main endpoint as
 * record drafts, decoded with the installed reader, with no reference data.
 * Every payload is one snapshot. Rejects when a payload cannot be read; drafts
 * are dated by `fetchedAt`, the instant the payloads were fetched.
 */
export function parseMainPayloads(
  feed: CatalogFeed,
  buffers: readonly Buffer[],
  fetchedAt: string,
  runner: ImporterRunner = importers(),
): Promise<DecodeResult> {
  return decode(runner, {
    feed,
    mode: "full",
    facts: {
      fetchedAt,
      cadenceSec: feed.cadenceSec,
      endpointUrls: endpointUrls(feed, NO_CREDENTIALS),
    },
    payloads: plainPayloads({ main: buffers }),
  });
}
