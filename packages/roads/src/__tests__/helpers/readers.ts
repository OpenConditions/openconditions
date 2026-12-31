import type { DocumentReader, ParseOutput } from "@openconditions/ingest-framework/importer";
import { readersOf } from "@openconditions/ingest-framework/test/readers";
import type { FlowOutput } from "@openconditions/road-network";
import type { RoadReaderFeed } from "../../feed-schema.js";
import type { FlowContext, FlowSites } from "../../flow-output.js";
import agencies from "../../importers/agencies.js";
import caltransLcs from "../../importers/caltrans-lcs.js";
import datex2 from "../../importers/datex2.js";
import datex2TravelTimes from "../../importers/datex2-travel-times.js";
import layouts from "../../importers/layouts.js";
import sensors from "../../importers/sensors.js";
import sevas from "../../importers/sevas.js";
import us511 from "../../importers/us-511.js";
import workZones from "../../importers/work-zones.js";
import measuredOracle from "../oracle/importer.js";

/** The domain's readers by format, for tests. */
export const roadsReaders = readersOf<RoadReaderFeed>([
  agencies,
  caltransLcs,
  datex2,
  datex2TravelTimes,
  layouts,
  measuredOracle,
  sensors,
  sevas,
  us511,
  workZones,
]);

/** What a road parse reads of a feed, for a test that writes only that. */
type ParsedFeed = Pick<RoadReaderFeed, "id" | "format" | "license" | "attribution"> &
  Partial<RoadReaderFeed>;

function readerOf(feed: ParsedFeed) {
  const reader = roadsReaders[feed.format];
  if (reader === undefined) throw new Error(`no roads reader for format ${feed.format}`);
  return reader;
}

/** One poll of a road event feed as its reader drafts it. */
export function parseEvents(
  feed: ParsedFeed,
  buffers: readonly Buffer[],
  opts: { fetchedAt?: string } = {},
): ParseOutput {
  return readerOf(feed).parse(
    feed as RoadReaderFeed,
    { main: buffers },
    { fetchedAt: opts.fetchedAt ?? new Date().toISOString(), reference: {} },
  );
}

/** One payload of a flow feed as its reader drafts it. */
export function parseFlows(
  feed: ParsedFeed,
  input: string | Buffer,
  sites: FlowSites | undefined,
  ctx: FlowContext,
): FlowOutput {
  const { features, observations, situations } = readerOf(feed).parse(
    feed as RoadReaderFeed,
    { main: [Buffer.from(input)] },
    {
      fetchedAt: ctx.now,
      cadenceSec: ctx.cadenceSec,
      reference: sites === undefined ? {} : { sites },
    },
  );
  return { features, observations, situations };
}

/** A measured-data document as its slot streams it. */
export function measuredDataReader(
  feed: ParsedFeed,
  sites: FlowSites | undefined,
  ctx: FlowContext,
): { write(chunk: string | Uint8Array): void; close(): FlowOutput } {
  const reader = readerOf(feed).stream?.(feed as RoadReaderFeed, {
    fetchedAt: ctx.now,
    cadenceSec: ctx.cadenceSec,
    reference: sites === undefined ? {} : { sites },
  }) as DocumentReader;
  return {
    write: (chunk) => reader.write(typeof chunk === "string" ? Buffer.from(chunk) : chunk),
    close: () => {
      const { features, observations, situations } = reader.close();
      return { features, observations, situations };
    },
  };
}
