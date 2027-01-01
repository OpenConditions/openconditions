/**
 * When a grant is checked next. A source says something new only when its
 * publisher polled it, so a check is due when the next poll is, and is
 * repeated until that poll shows. What a deadline leaves between the poll and
 * its end decides how often: a check that is just missed and one whose answer
 * is lost must both still leave time. A quiet or slow source is asked at least
 * every few minutes all the same, so that a denial or an erasure never waits
 * for its next poll.
 */

import type postgres from "postgres";
import { closeGrants } from "./authority.js";
import type { HeldGrant } from "./grants.js";

/** Only release the exact grant the completed walk made the deadline known for. */
export async function releaseUnserviceable(sql: postgres.Sql, grant: HeldGrant, now: string) {
  await sql.begin(async (tx) => {
    const [held] = await tx`SELECT 1 FROM conditions.peer_grant WHERE ref=${grant.ref}
   AND grant_id=${grant.grant_id} AND generation=${grant.generation} AND epoch=${grant.epoch}
   AND state='current' AND deadline_at=${grant.deadline_at} FOR UPDATE`;
    if (held) await closeGrants(tx, [grant.ref], "released", now);
  });
}

/** Never more often than this for one grant. */
export const MIN_SLOT_SEC = 8;
export const CONTROL_TIMEOUT_MS = 2000;

/** Never less often than this, however slow the source: how long a denial may wait. */
export const MAX_QUIET_SEC = 300;

/** How often a source nobody polls is asked: the crowd reports at any time. */
const UNPOLLED_SEC = 60;

/** How long after a poll begins its publication is expected. */
const SETTLE_SEC = 3;

/** What stands between a publisher's commit and a receiver's reader, besides waiting for the next check. */
export interface Overheads {
  /** The clocks of the two may differ by this much, against the receiver. */
  skewSec: number;
  jitterSec: number;
  /** Reading, signing, verifying and landing the answers. */
  serviceSec: number;
  /** One request and its answer. */
  roundTripSec: number;
  /** Pages sent before the check gets its turn. */
  waitingPages: number;
}

/** Model assumptions only. Checks have a separate path and a bounded request timeout. */
export const OVERHEADS: Overheads = {
  skewSec: 30,
  jitterSec: 2,
  serviceSec: 3,
  roundTripSec: CONTROL_TIMEOUT_MS / 1000,
  waitingPages: 0,
};

const fixedDelay = (o: Overheads) =>
  SETTLE_SEC + o.skewSec + o.jitterSec + o.serviceSec + o.roundTripSec * (2 + o.waitingPages);

/**
 * The longest a poll's word takes to reach a reader when its first check just
 * missed it and the answer to the second was lost.
 */
export const worstDelaySec = (slotSec: number, o: Overheads = OVERHEADS): number =>
  2 * slotSec + fixedDelay(o);

export interface GrantClock {
  /** The last poll of the source known here; null when none is. */
  polledAt: number | null;
  cadenceSec: number;
  /** The earliest end of a record the next poll would extend; null when none has one. */
  deadline: number | null;
  /** When what was read changes though nothing is written. */
  boundary: number | null;
}

export interface NextCheck {
  at: number;
  /** How long until the check after that, while the poll waited for does not show. */
  slotSec: number;
  /** Whether a lost answer still leaves the records standing until they are renewed. */
  keepsDeadline: boolean;
}

/** When to check a grant next, seen from `now` (epoch milliseconds). */
export function nextCheck(clock: GrantClock, now: number, o: Overheads = OVERHEADS): NextCheck {
  const soonest = (...times: (number | null)[]) =>
    Math.max(
      now + MIN_SLOT_SEC * 1000,
      Math.min(now + MAX_QUIET_SEC * 1000, ...times.filter((t): t is number => t !== null)),
    );
  if (clock.cadenceSec <= 0 || clock.polledAt === null) {
    return {
      at: soonest(now + UNPOLLED_SEC * 1000, clock.boundary),
      slotSec: UNPOLLED_SEC,
      keepsDeadline: true,
    };
  }
  const expected = clock.polledAt + (clock.cadenceSec + SETTLE_SEC) * 1000;
  const margin =
    clock.deadline === null || clock.deadline <= now
      ? null
      : (clock.deadline - clock.polledAt) / 1000 - clock.cadenceSec;
  const relaxed = Math.min(MAX_QUIET_SEC, Math.max(15, clock.cadenceSec / 4));
  const slotSec =
    margin === null
      ? relaxed
      : Math.min(relaxed, Math.max(MIN_SLOT_SEC, Math.ceil((margin - fixedDelay(o)) / 2) - 1));
  return {
    at: soonest(expected > now ? expected : now + slotSec * 1000, clock.boundary),
    slotSec,
    keepsDeadline: margin === null || worstDelaySec(slotSec, o) < margin,
  };
}

/** How long to leave a peer alone after its `failures`th failure in a row, before jitter. */
export const backoffSec = (failures: number): number =>
  Math.min(600, 10 * 2 ** Math.max(0, Math.min(failures, 10) - 1));
