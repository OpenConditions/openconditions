import { pollTickSec } from "./pipeline/run.js";

/** How often the segment speeds are refreshed from the latest readings. */
export const SPEED_REFRESH_MINUTES = 5;

/**
 * A feed's poll ticks, set apart from the other feeds' by a second and minute
 * fixed by its id. Started on the same second, every feed opened its
 * connections and parsed at once: at :00 connections to unrelated publishers
 * timed out together, and the parses queued behind one another on the one
 * ingest thread.
 */
export function feedCron(feedId: string, cadenceSec: number, product?: string): string {
  const tickSec = pollTickSec(cadenceSec);
  if (tickSec < 60) return `*/${tickSec} * * * * *`;
  const offset = stableHash(feedId);
  const second = offset % 60;
  const mins = Math.round(tickSec / 60);
  // Reserve at least a minute for the heavy ingest worker to finish before
  // primary fuses speeds. Keep the stable seconds spread and poll frequency.
  const minute =
    product === "traveltimes" && mins === SPEED_REFRESH_MINUTES
      ? mins - 2
      : Math.floor(offset / 60) % mins;
  return mins >= 60 ? `${second} ${minute} * * * *` : `${second} ${minute}-59/${mins} * * * *`;
}

/** Per-feed seconds offset within a minute, fixed by its id. */
export function feedOffsetSec(feedId: string): number {
  return stableHash(feedId) % 60;
}

/** FNV-1a: the same offset for a feed on every start and every instance. */
function stableHash(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}
