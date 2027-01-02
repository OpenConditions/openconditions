import {
  emptyParseOutput,
  keptUntil,
  type ParseOutput,
  type SlotReader,
} from "@openconditions/ingest-framework/importer";
import type { RoadReaderFeed } from "./feed-schema.js";
import { feedToSourceDescriptor } from "./feeds.js";
import { situationDrafts } from "./situation/assemble.js";
import {
  type ReadOptions,
  type RoadSnapshotReport,
  readSnapshots,
  type SnapshotEvent,
} from "./snapshot.js";
import { roadSnapshotAccounting } from "./snapshot-accounting.js";
import type { SourceDescriptor } from "./types.js";

/** How one situation format reads a payload. */
export type EventFormat = ParsedFormat | ReportedFormat;

interface ParsedFormat {
  /** The records of one payload, each a road event. */
  parse(input: Buffer, source: SourceDescriptor): SnapshotEvent[];
}

interface ReportedFormat {
  /**
   * The same records with a disposition for every input record. What a poll
   * says is decided over all its payloads, by source identity and version. A
   * source that declares a complete snapshot is read `strict`, which refuses
   * a candidate it cannot fully account for.
   */
  report(input: Buffer, source: SourceDescriptor, options: ReadOptions): RoadSnapshotReport;
  /**
   * Set for a source whose answer never proves on its own that an absent
   * record has ended: it is always accounted for, says so until its feed
   * declares a complete snapshot, and its records expire with the feed's
   * freshness window, `always` or only while it is `partial`.
   */
  expires?: "always" | "partial";
}

/**
 * One poll of a roads event feed as situation drafts. Every payload of the
 * poll is one snapshot: the assembler folds records across all of them. A
 * complete-snapshot source also accounts for every input record. Throws when
 * two of them contradict each other. `fetchedAt`
 * is the instant the poll fetched the payloads, which drafts are dated by.
 */
function readEvents(
  format: EventFormat,
  feed: RoadReaderFeed,
  buffers: readonly Buffer[],
  fetchedAt: string,
): ParseOutput {
  const source = feedToSourceDescriptor(feed, new Date(fetchedAt));
  const out = emptyParseOutput();
  if ("parse" in format) {
    const events = buffers.flatMap((b) => format.parse(b, source));
    out.situations = situationDrafts(events, { source, fetchedAt });
    return out;
  }
  const complete = feed.snapshot?.completeness === "complete";
  const { expires } = format;
  if (expires !== undefined) out.situationsComplete = complete;
  const strict = complete || expires !== undefined;
  const reports = buffers.map((b) => format.report(b, source, { fetchedAt, strict }));
  const { reconciled, events } = readSnapshots(source.id, reports, { strict });
  if (!strict) {
    out.situations = situationDrafts(events, { source, fetchedAt });
    return out;
  }
  const members = new Map<string, string[]>();
  out.situations = situationDrafts(events, {
    source,
    records: reconciled.records,
    members,
    fetchedAt,
  });
  if (expires === "always" || (expires === "partial" && !complete)) {
    // Partial-source retention must not keep a vanished incident public forever.
    // This is an operator retrieval TTL, not an inferred publisher timestamp.
    const until = (at: string) =>
      new Date(Date.parse(at) + (feed.freshnessWindowSec ?? 900) * 1000).toISOString();
    for (const draft of out.situations) {
      const freshness = draft["freshness"] as { fetchedAt: string; expiresAt?: string };
      freshness.expiresAt = until(freshness.fetchedAt);
    }
    keptUntil(source.id, until(fetchedAt));
  }
  out.records = roadSnapshotAccounting(reconciled, members);
  return out;
}

/** The full decode of a situation format. */
export const events = (format: EventFormat): NonNullable<SlotReader<RoadReaderFeed>["full"]> => {
  return (feed, payloads, ctx) => readEvents(format, feed, payloads["main"] ?? [], ctx.fetchedAt);
};
