import {
  RECORD_SKIP_REASONS,
  type RecordSkipReason,
  type SkipCounts,
  type SkipReason,
  type UnreadEntries,
} from "@openconditions/importer-contract";
import type { ParseOutput } from "./parse-output.js";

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

/** What a source's list holds that could not be read, by what its entries still tell. */
interface Unread {
  ids: Set<string>;
  parts: Set<string>;
  settled: Set<string>;
  over: Set<string>;
  endedParts: Set<string>;
  entries: number;
  unnamed: number;
  expiresAt?: string;
}

const unreadBySource = new Map<string, Unread>();

function unreadOf(sourceId: string): Unread {
  let unread = unreadBySource.get(sourceId);
  if (unread === undefined) {
    unread = {
      ids: new Set(),
      parts: new Set(),
      settled: new Set(),
      over: new Set(),
      endedParts: new Set(),
      entries: 0,
      unnamed: 0,
    };
    unreadBySource.set(sourceId, unread);
  }
  return unread;
}

const ofRecords: ReadonlySet<SkipReason> = new Set(RECORD_SKIP_REASONS);

/**
 * Add to a source's count of skips for one reason in the current run. Records skipped here
 * are entries of its list that do not say which record they are of. Anything stored that is
 * missing from the same answer may be one of them, and is kept for a while. Use
 * {@link recordUnread} wherever the entry has an id, and {@link countSkipped} for what is no
 * entry of the list.
 */
export function recordSkipped(sourceId: string, reason: SkipReason, count = 1): void {
  if (count <= 0) return;
  countSkipped(sourceId, reason, count);
  // A record left out for its licence was read all the same.
  if (!ofRecords.has(reason) || reason === "unlicensed") return;
  const unread = unreadOf(sourceId);
  unread.entries += count;
  unread.unnamed += count;
}

/** The same for what is no entry of its own: a part of a record that is kept, or a live state. */
export function countSkipped(sourceId: string, reason: SkipReason, count = 1): void {
  if (count <= 0) return;
  const counts = bySource.get(sourceId) ?? {};
  counts[reason] = (counts[reason] ?? 0) + count;
  bySource.set(sourceId, counts);
}

/**
 * Leaves out an entry of a source's list that cannot be read, of the record stored under
 * `id`: still listed, it stands as it was last read, and every other record the answer
 * lacks ends as usual. With several ids it may be stored under each of them. One without an
 * id is skipped as {@link recordSkipped} does.
 */
export function recordUnread(
  sourceId: string,
  reason: RecordSkipReason,
  id: string | undefined | readonly string[],
): void {
  if (id === undefined) {
    recordSkipped(sourceId, reason);
    return;
  }
  countSkipped(sourceId, reason);
  keepStored(sourceId, id);
}

/**
 * What an entry that cannot be read is listed under: the first of the ids it may have that it
 * states. One in a form nobody reads names nothing, and then no other does in its place.
 */
export function statedId(...ids: readonly unknown[]): string | undefined {
  const id = ids.find((one) => one != null && (typeof one !== "string" || one.trim() !== ""));
  return typeof id === "string" || typeof id === "number" ? String(id) : undefined;
}

/** Keeps what is stored under `id` for entries whose skips are counted elsewhere. */
export function keepStored(sourceId: string, id: string | readonly string[], entries = 1): void {
  const unread = unreadOf(sourceId);
  unread.entries += entries;
  for (const one of typeof id === "string" ? [id] : id) unread.ids.add(one);
}

/**
 * Names a record that could not be read by the source's own id, where it may be one part of
 * a situation that others tell of as well: what is stored of that part stands.
 */
export function keepPart(sourceId: string, recordId: string): void {
  unreadOf(sourceId).parts.add(recordId);
}

/**
 * Reads one source record with `read`. A field of another JSON type than the
 * format gives it (a number for a name, a string for a list) makes reading it
 * throw a TypeError; that record is then counted as malformed and whatever it
 * had added to `out` taken back, so it cannot fail the poll or leave half a
 * site. Any other error still fails the parse. `id` is what the record is stored
 * under; one without is a part or a state of another.
 */
export function readRecord(
  feedId: string,
  read: () => void,
  out?: Pick<ParseOutput, "features" | "observations" | "offers">,
  id?: string,
): void {
  const lengths =
    out === undefined
      ? undefined
      : {
          features: out.features.length,
          observations: out.observations.length,
          offers: out.offers.length,
        };
  try {
    read();
  } catch (error) {
    if (!(error instanceof TypeError)) throw error;
    if (out && lengths) {
      out.features.length = lengths.features;
      out.observations.length = lengths.observations;
      out.offers.length = lengths.offers;
    }
    if (id === undefined) countSkipped(feedId, "malformed");
    else recordUnread(feedId, "malformed", id);
  }
}

/**
 * Says that the record stored under `id` has ended by the answer's own word, which outweighs
 * whatever else of it cannot be read. `part` is the source's own id of one that may be a part
 * of a situation, as {@link keepPart} has it.
 */
export function recordEnded(sourceId: string, id: string, part?: string): void {
  const { settled, endedParts } = unreadOf(sourceId);
  settled.add(id);
  if (part !== undefined) endedParts.add(part);
}

/**
 * The same by the word of one entry, where nothing tells which of two copies in the list is the
 * newer: a record that another entry names which nobody can read stands. `unread` is why the
 * entry itself is left out, where it cannot be read either.
 */
export function recordOver(
  sourceId: string,
  id: string | readonly string[],
  unread?: RecordSkipReason,
): void {
  const { over } = unreadOf(sourceId);
  for (const one of typeof id === "string" ? [id] : id) over.add(one);
  if (unread === undefined) return;
  countSkipped(sourceId, unread);
  keepStored(sourceId, []);
}

/**
 * Says until when what is kept for an unread entry stands, for a format whose records are
 * good for a time after each answer that lists them.
 */
export function keptUntil(sourceId: string, expiresAt: string): void {
  unreadOf(sourceId).expiresAt = expiresAt;
}

/** Read and clear what a source's list held that could not be read; undefined where nothing was. */
export function drainUnread(sourceId: string): UnreadEntries | undefined {
  const unread = unreadBySource.get(sourceId);
  unreadBySource.delete(sourceId);
  if (unread === undefined) return undefined;
  const { ids, parts, settled, over, endedParts, entries, unnamed, expiresAt } = unread;
  if (entries === 0) return undefined;
  for (const id of over) if (!ids.has(id)) settled.add(id);
  return {
    entries,
    ids: [...ids].filter((id) => !settled.has(id)),
    unnamed,
    parts: [...parts].filter((part) => !endedParts.has(part)),
    settled: [...settled],
    ...(expiresAt === undefined ? {} : { expiresAt }),
  };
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
  unreadBySource.clear();
}
