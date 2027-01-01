import {
  accountFor,
  type DocumentReader,
  type ParseContext,
  type SlotReader,
} from "@openconditions/ingest-framework/importer";
import type { RoadReaderFeed } from "../feed-schema.js";
import { feedToSourceDescriptor } from "../feeds.js";
import { flowParseOutput } from "../flows.js";
import { travelTimeReader } from "./output.js";
import type { TravelTimeRoutes } from "./routes.js";

/** Reads one document of journey times against the feed's route table, chunk by chunk. */
export function travelTimeDocument(feed: RoadReaderFeed, ctx: ParseContext): DocumentReader {
  const table = ctx.reference["sites"] as TravelTimeRoutes | undefined;
  if (table === undefined) throw new Error(`${feed.id}: no route table to place the times by`);
  const reader = travelTimeReader(
    feedToSourceDescriptor(feed, new Date(ctx.fetchedAt)),
    feed.format,
    table,
    { now: ctx.fetchedAt, tableOutdated: () => ctx.referenceOutdated?.("sites") },
  );
  return { write: (chunk) => reader.write(chunk), close: () => flowParseOutput(reader.close()) };
}

/** The same document held whole. */
export const parseTravelTimes: NonNullable<SlotReader<RoadReaderFeed>["full"]> = (
  feed,
  payloads,
  ctx,
) => {
  const [document, ...others] = payloads["main"] ?? [];
  // A second document would withdraw what the first one states.
  if (document === undefined || others.length > 0) {
    throw new Error(`${feed.id}: one document of travel times is expected`);
  }
  const reader = travelTimeDocument(feed, ctx);
  reader.write(document);
  const output = reader.close();
  accountFor(document);
  return output;
};
