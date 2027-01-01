import type { Done, ResultClass, SkipCounts } from "@openconditions/importer-contract";

type Rec = Record<string, unknown>;

/** How far a publisher's clock may run ahead of this host's. */
const AHEAD_MS = 5 * 60_000;

/**
 * The latest instant a publisher may state now. By this host's own clock: what
 * is fetched over minutes may be newer than the start of its poll.
 */
export const latestInstant = (fetchedAt: string, now: number = Date.now()): number =>
  Math.max(Date.parse(fetchedAt) || 0, now) + AHEAD_MS;

/** Throws for a publisher's clock that cannot be read or lies ahead. */
export function assertClock(what: string, written: string, latest: number): void {
  const at = Date.parse(written);
  if (Number.isNaN(at)) throw new Error(`${what} cannot be read: ${written.slice(0, 64)}`);
  if (at > latest) throw new Error(`${what} lies in the future: ${written}`);
}

/** Readings that say what will be, and may be dated so. */
const AHEAD_OF_TIME = new Set(["forecast", "scheduled"]);

/**
 * Holds what a reader says of its publisher's clocks to this host's, for every
 * format alike. Whatever is ordered by one only ever moves forward, so a single
 * date far ahead would keep out everything true that follows. A clock of the
 * answer, or of one of its items, refuses the answer. A reading dated ahead is
 * left out as malformed, and the others stand.
 */
export function holdClocks(
  facts: Done["facts"],
  records: Record<ResultClass, Rec[]>,
  latest: number,
): SkipCounts {
  const { clocks, publication, situationsPublishedAt } = facts;
  if (clocks) {
    assertClock("the answer's clock", clocks.published, latest);
    for (const { id, sent } of clocks.items) assertClock(`the clock of ${id}`, sent, latest);
  }
  for (const at of [publication?.sourcePublishedAt, situationsPublishedAt]) {
    if (at !== undefined) assertClock("the clock of the publication", at, latest);
  }
  const before = records.observations.length;
  records.observations = records.observations.filter((reading) => {
    if (AHEAD_OF_TIME.has(String(reading["temporality"]))) return true;
    const time = (reading["phenomenonTime"] ?? {}) as { instant?: unknown; start?: unknown };
    // One without a readable time is refused by its own model, with the reason.
    return !(Date.parse(String(time.instant ?? time.start)) > latest);
  });
  const ahead = before - records.observations.length;
  return ahead === 0 ? {} : { malformed: ahead };
}
