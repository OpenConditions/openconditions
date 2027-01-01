import type { Evidence } from "./messages.js";

const earlier = (a: string, b: string) => (Date.parse(a) <= Date.parse(b) ? a : b);

/**
 * A walk covers its first poll. Keep each shorter limit, even after it passes.
 * The current cadence says when to expect the next poll.
 */
export const cappedEvidence = (begun: Evidence | null, now: Evidence | null): Evidence | null =>
  begun === null || now === null
    ? (begun ?? now)
    : {
        polledAt: begun.polledAt,
        cadenceSec: now.cadenceSec,
        readingsUntil: earlier(begun.readingsUntil, now.readingsUntil),
        offersUntil: earlier(begun.offersUntil, now.offersUntil),
        recordsUntil: earlier(begun.recordsUntil, now.recordsUntil),
      };
