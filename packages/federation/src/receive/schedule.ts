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
import { type HeldGrant, lockGrant } from "./grants.js";

type DatedGrant = Pick<
  HeldGrant,
  | "polled_at"
  | "poll_started_at"
  | "cadence_sec"
  | "deadline_at"
  | "confirmation_until"
  | "boundary_at"
  | "expires_at"
>;

/** Earliest limit that applies to this selection, including a shorter poll confirmation. */
export function grantClock(g: DatedGrant): GrantClock {
  return {
    polledAt: g.polled_at?.getTime() ?? null,
    pollStartedAt: g.poll_started_at?.getTime() ?? null,
    cadenceSec: g.cadence_sec,
    deadline: Math.min(
      g.deadline_at?.getTime() ?? Infinity,
      g.confirmation_until?.getTime() ?? Infinity,
      g.expires_at.getTime(),
    ),
    boundary: g.boundary_at?.getTime() ?? null,
  };
}

/** A decision about the old walk or its evidence cannot close a grant repaired in the meantime. */
export async function releaseUnserviceable(sql: postgres.Sql, grant: HeldGrant, now: string) {
  return sql.begin(async (tx) => {
    const held = await lockGrant(tx, grant.ref, now);
    if (
      held?.state !== "current" ||
      held.grant_id !== grant.grant_id ||
      held.generation !== grant.generation ||
      held.epoch !== grant.epoch ||
      held.baseline !== grant.baseline ||
      held.base !== grant.base ||
      held.walk?.id !== grant.walk?.id ||
      held.walk?.page !== grant.walk?.page ||
      held.polled_at?.getTime() !== grant.polled_at?.getTime() ||
      held.poll_started_at?.getTime() !== grant.poll_started_at?.getTime() ||
      held.cadence_sec !== grant.cadence_sec ||
      grantClock(held).deadline !== grantClock(grant).deadline
    )
      return false;
    await closeGrants(tx, [grant.ref], "released", now);
    return true;
  }) as Promise<boolean>;
}

/** Never more often than this for one grant. */
export const MIN_SLOT_SEC = 8;
export const CONTROL_TIMEOUT_MS = 2000;

/** How long a grant stands without an answered check, however slow the source: how long a denial may wait. */
export const MAX_QUIET_SEC = 300;

/** Never less often than this, so that lost answers can be asked for again before that limit. */
export const QUIET_CHECK_SEC = 240;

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

const landingDelay = (o: Overheads) =>
  o.skewSec + o.serviceSec + o.roundTripSec * (2 + o.waitingPages);

// A lost answer times out, waits two seconds and a timer tick, then the
// successful check may need to interrupt one outstanding page.
const retryDelay = (o: Overheads) => CONTROL_TIMEOUT_MS / 1000 + 3 + o.roundTripSec;
const fixedDelay = (o: Overheads) => SETTLE_SEC + o.jitterSec + landingDelay(o);

/**
 * The longest a poll's word takes to reach a reader when its first check just
 * missed it and the answer to the second was lost.
 */
export const worstDelaySec = (slotSec: number, o: Overheads = OVERHEADS): number =>
  slotSec + Math.max(slotSec, o.roundTripSec + retryDelay(o)) + fixedDelay(o);

type WalkingGrant = DatedGrant & { walk: { overlapSince?: number } | null };

/** Leave at most one poll interval of outstanding changes, capped by the
 * quiet check interval even for unpolled sources. Both times are local. */
export function withinOverlapBudget(grant: WalkingGrant, at: number): boolean {
  const since = grant.walk?.overlapSince;
  const seconds = Math.min(grant.cadence_sec || MAX_QUIET_SEC, MAX_QUIET_SEC);
  return since === undefined || at < since + seconds * 1000;
}

const landedAt = (at: number, o: Overheads) => at + 1000 * (o.serviceSec + o.roundTripSec);

/**
 * Whether a selection already shown may read what changed. The answer brings a
 * proof of its own, so no deadline of the last one holds it back, lapsed or
 * about to: each record still ends at its own until the page that renews it
 * lands. The grant's end and the age of an overlap bound the repair.
 */
export function canRepair(grant: WalkingGrant, at: number, o: Overheads = OVERHEADS): boolean {
  const finished = landedAt(at, o);
  return (
    withinOverlapBudget(grant, finished) && finished + 1000 * o.skewSec < grant.expires_at.getTime()
  );
}

/** Before a selection is first shown, a repair can recover evidence already
 * lapsed before the scan. Live limits, grant expiry and the local age bound
 * still apply to that repair. */
export function canLand(grant: WalkingGrant, at: number, o: Overheads = OVERHEADS) {
  if (!canRepair(grant, at, o)) return false;
  const since = grant.walk?.overlapSince;
  const limit = (date: Date | null) =>
    date === null || (since !== undefined && date.getTime() <= since) ? Infinity : date.getTime();
  return (
    landedAt(at, o) + 1000 * o.skewSec <
    Math.min(limit(grant.deadline_at), limit(grant.confirmation_until))
  );
}

export interface GrantClock {
  /** The last poll of the source known here; null when none is. */
  polledAt: number | null;
  /** The start of that same poll, when the publisher still has its attempt. */
  pollStartedAt?: number | null;
  cadenceSec: number;
  /** The earliest end of a record the next poll would extend; null when none has one. */
  deadline: number | null;
  /** When what was read changes though nothing is written. */
  boundary: number | null;
}

export interface NextCheck {
  at: number;
  /** Maximum spread still leaving the retry strictly inside the deadline. */
  jitterSec: number;
  /** How long until the check after that, while the poll waited for does not show. */
  slotSec: number;
  /** Whether a lost answer still leaves the records standing until they are renewed. */
  keepsDeadline: boolean;
}

/**
 * The next poll, what the deadline leaves after it, and how often a check may
 * then miss it. The poll starts on the source's cadence: the previous request's
 * duration neither delays that tick nor extends a record's serving window.
 */
function cycleOf(started: number, cadenceSec: number, deadline: number | null, o: Overheads) {
  const poll = started + cadenceSec * 1000;
  const margin = ((deadline ?? Infinity) - poll) / 1000;
  const relaxed = Math.min(QUIET_CHECK_SEC, Math.max(15, cadenceSec / 4));
  const slotSec = Math.min(
    relaxed,
    Math.max(MIN_SLOT_SEC, Math.ceil((margin - fixedDelay(o)) / 2) - 1),
  );
  return { poll, margin, slotSec };
}

/** When to check a grant next, seen from `now` (epoch milliseconds). */
export function nextCheck(clock: GrantClock, now: number, o: Overheads = OVERHEADS): NextCheck {
  const soonest = (...times: (number | null)[]) =>
    Math.max(
      now + MIN_SLOT_SEC * 1000,
      Math.min(now + QUIET_CHECK_SEC * 1000, ...times.filter((t): t is number => t !== null)),
    );
  if (clock.cadenceSec <= 0 || clock.polledAt === null) {
    return {
      at: soonest(now + UNPOLLED_SEC * 1000, clock.boundary),
      jitterSec: o.jitterSec,
      slotSec: UNPOLLED_SEC,
      keepsDeadline: clock.deadline === null || clock.deadline > now,
    };
  }
  const { poll, margin, slotSec } = cycleOf(
    clock.pollStartedAt ?? clock.polledAt,
    clock.cadenceSec,
    clock.deadline,
    o,
  );
  const expected = poll + SETTLE_SEC * 1000;
  const at = soonest(expected > now ? expected : now + slotSec * 1000, clock.boundary);
  // Admission must fit a full poll cycle. Once the first check has missed,
  // its elapsed time is already in 'at'. Reserve only the loss and landing
  // after the next request, shortening its jitter if necessary.
  const left = ((clock.deadline ?? Infinity) - at) / 1000 - retryDelay(o) - landingDelay(o);
  return {
    at,
    jitterSec: Math.min(o.jitterSec, Math.max(0, Math.ceil(left) - 1)),
    slotSec,
    keepsDeadline: worstDelaySec(slotSec, o) < margin && left > 0,
  };
}

/**
 * Whether a selection already shown can go on as it is. The limits it has as a
 * whole must leave time for their renewal. A record whose renewal is late ends
 * at its own deadline and takes nothing else with it. It counts only if the
 * source renews it too close to that deadline for a reader here, which no later
 * poll improves. One that ends before the next poll ends at its publisher too.
 */
export function canServe(grant: DatedGrant, now: number, o: Overheads = OVERHEADS): boolean {
  const whole = grantClock({ ...grant, deadline_at: null });
  if (!nextCheck(whole, now, o).keepsDeadline) return false;
  const started = whole.pollStartedAt ?? whole.polledAt;
  if (grant.deadline_at === null || started === null || whole.cadenceSec <= 0) return true;
  const { margin, slotSec } = cycleOf(started, whole.cadenceSec, grant.deadline_at.getTime(), o);
  return margin <= 0 || worstDelaySec(slotSec, o) < margin;
}

/** How long to leave a peer alone after its `failures`th failure in a row, before jitter. */
export const backoffSec = (failures: number): number =>
  Math.min(600, 10 * 2 ** Math.max(0, Math.min(failures, 10) - 1));
