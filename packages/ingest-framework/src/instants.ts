import { instantMs } from "@openconditions/importer-contract";

/** How far a publisher's clock may run ahead of this host's. */
export const CLOCK_LEAD_MS = 5 * 60_000;

/**
 * The latest instant a publisher may state in an answer of `fetchedAt`, in epoch
 * ms. That is often the start of a poll, and what is downloaded minutes into
 * it may be newer.
 */
export const latestStated = (fetchedAt: string): number => Date.parse(fetchedAt) + CLOCK_LEAD_MS;

/** An instant in UTC, without milliseconds when it has none, as the drafts carry it. */
export function utcInstant(at: Date): string {
  return at.toISOString().replace(/\.000Z$/, "Z");
}

/** A date, or a date and a time of day without an offset. */
const OFFSETLESS = /^\d{4}-\d\d-\d\d(?:(T)\d\d:\d\d(?::\d\d(?:\.\d+)?)?)?$/i;

/**
 * A publisher's time in milliseconds since the epoch, or undefined when it
 * is not one a record can carry: see {@link instantMs}. A date alone is its
 * midnight, and a time written without an offset is read as UTC, never in the
 * host's zone, so every instance reads a payload alike.
 */
export function epochOf(value: unknown): number | undefined {
  if (typeof value !== "string") return undefined;
  const local = OFFSETLESS.exec(value);
  if (local === null) return instantMs(value);
  return instantMs(local[1] === undefined ? `${value}T00:00Z` : `${value}Z`);
}

export function instantOf(value: string | undefined): string | undefined {
  const ms = epochOf(value);
  return ms === undefined ? undefined : utcInstant(new Date(ms));
}
