import {
  emptyParseOutput,
  keptUntil,
  type ParseOutput,
  recordEnded,
  type SlotReader,
} from "@openconditions/ingest-framework/importer";
import { sourceRecordId } from "@openconditions/model";
import { localIdOf } from "./event-skips.js";
import type { RoadReaderFeed } from "./feed-schema.js";
import { feedToSourceDescriptor } from "./feeds.js";
import { situationDrafts } from "./situation/assemble.js";
import {
  type RoadSnapshotReport,
  readableOf,
  reconcileRoadSnapshots,
  type SnapshotEvent,
} from "./snapshot.js";
import { roadSnapshotAccounting } from "./snapshot-accounting.js";
import type { SourceDescriptor } from "./types.js";

/** How one situation format reads a payload. */
export interface EventFormat {
  /** The records of one payload, each a road event. */
  parse(input: Buffer, source: SourceDescriptor): SnapshotEvent[];
  /**
   * The same records with a disposition for every input record. A source that
   * declares a complete snapshot is read through it, which reconciles
   * partitions by source identity and refuses a candidate it cannot fully
   * account for.
   */
  report?(
    input: Buffer,
    source: SourceDescriptor,
    opts: { fetchedAt?: string },
  ): RoadSnapshotReport;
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
  const complete = feed.snapshot?.completeness === "complete";
  const { expires } = format;
  const report = complete || expires !== undefined ? format.report : undefined;
  const out = emptyParseOutput();
  if (expires !== undefined) out.situationsComplete = complete;
  if (report === undefined) {
    const events = buffers.flatMap((b) => format.parse(b, source));
    out.situations = situationDrafts(events, { source, fetchedAt });
    return out;
  }
  const reports = buffers.map((b) => readableOf(report(b, source, { fetchedAt }), source.id));
  const reconciled = reconcileRoadSnapshots(reports);
  // Reconciliation orders by id; the assembler reads document order (a
  // group's first record leads it), so the selected events go back to it.
  const position = new Map<string, number>();
  for (const r of reports.flatMap(({ records }) => records)) {
    if (!position.has(r.id)) position.set(r.id, position.size);
  }
  const events = [...reconciled.observations].sort(
    (a, b) => (position.get(a.id) ?? Infinity) - (position.get(b.id) ?? Infinity),
  );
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
  // Cancelled records are no longer among those that nobody can read.
  for (const id of reconciled.terminalIds)
    recordEnded(source.id, sourceRecordId("situation", source.id, localIdOf(source.id, id)));
  out.records = roadSnapshotAccounting(reconciled, members);
  return out;
}

/** The full decode of a situation format. */
export const events = (format: EventFormat): NonNullable<SlotReader<RoadReaderFeed>["full"]> => {
  return (feed, payloads, ctx) => readEvents(format, feed, payloads["main"] ?? [], ctx.fetchedAt);
};
