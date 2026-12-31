import {
  RECORD_SKIP_REASONS,
  type SkipCounts,
  type SkipReason,
} from "@openconditions/importer-contract";

export {
  RECORD_SKIP_REASONS,
  type RecordSkipReason,
  type SkipCounts,
  type SkipReason,
  VALUE_SKIP_REASONS,
} from "@openconditions/importer-contract";

/**
 * Per-source counters for what a parser deliberately left unread, by reason.
 *
 * A parser that drops a record, or ignores a value it cannot read, produces
 * nothing a status page could show: a feed losing its every closure to an
 * unsupported location reference, or to a renamed enum value, looks exactly
 * like a healthy, quiet feed. Recording each skip under its reason makes the
 * loss measurable in `GET /feeds/status`.
 *
 * Counts accumulate across an invocation's payloads and are drained once, by
 * the copy of this module the reader itself was built with. The pipeline counts
 * the dropped records among the run's rejected ones, so a format records them
 * here instead of in its `ParseOutput.rejected`.
 */

const bySource = new Map<string, SkipCounts>();

/** Add to a source's count of skips for one reason in the current run. */
export function recordSkipped(sourceId: string, reason: SkipReason, count = 1): void {
  if (count <= 0) return;
  const counts = bySource.get(sourceId) ?? {};
  counts[reason] = (counts[reason] ?? 0) + count;
  bySource.set(sourceId, counts);
}

/**
 * Read and clear a source's accumulated counts. Draining keeps each run's
 * numbers independent: a status page showing a monotonically growing total
 * would say nothing about whether the loss is still happening.
 */
export function drainSkipped(sourceId: string): SkipCounts {
  const counts = bySource.get(sourceId) ?? {};
  bySource.delete(sourceId);
  return counts;
}

/** The source records the counts say were dropped, value-level skips excluded. */
export function skippedRecords(counts: SkipCounts): number {
  return RECORD_SKIP_REASONS.reduce((sum, reason) => sum + (counts[reason] ?? 0), 0);
}

/** Two runs' or two parses' counts summed per reason. */
export function addSkips(a: SkipCounts, b: SkipCounts): SkipCounts {
  const out: SkipCounts = { ...a };
  for (const [reason, count] of Object.entries(b) as [SkipReason, number][]) {
    if (count > 0) out[reason] = (out[reason] ?? 0) + count;
  }
  return out;
}

/** Test seam: forget every counter. */
export function __resetSkips(): void {
  bySource.clear();
}
