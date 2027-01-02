import { createHash } from "node:crypto";
import type { Sql } from "./bulk.js";

/** What an answer lacks most of: a source's polled change-only series, or its records. */
export type ShrinkScope = "series" | "records";

/** The answers in a row that have to agree before what they lack ends. */
export const SHRINK_CONFIRM_ANSWERS = 3;

/**
 * The least time from the first of those answers to the last, so a feed polled every
 * minute does not confirm a cut-off list its publisher serves for a few minutes.
 */
export const SHRINK_CONFIRM_SEC = 600;

/** By how much a timer may fire sooner after the last time: polls ten minutes apart are. */
const TIMER_LATENESS_SEC = 10;

/** Whether what `answers` in a row said, the first and the last at these times in ms, has lasted. */
export const hasLasted = (answers: number, firstMs: number, lastMs: number): boolean =>
  answers >= SHRINK_CONFIRM_ANSWERS &&
  lastMs - firstMs >= (SHRINK_CONFIRM_SEC - TIMER_LATENESS_SEC) * 1000;

/** A complete answer, as far as the next one is measured by it. */
export interface Listing {
  /** What it names, a number each: the id of a series, or {@link entryOf} a record. */
  entries: readonly string[];
  /** How many it lists, those without a record to store and those nobody can read among them. */
  listed: number;
}

/** A record as a {@link Listing} names it: by a digest, so that no id is kept that may have to be erased. */
export const entryOf = (id: string): string =>
  createHash("sha256").update(id).digest().readBigInt64BE().toString();

/** What `now` makes of the entries of `before`: how many it names again, and how many others. */
export function entriesBetween(
  before: readonly string[],
  now: readonly string[],
): { stated: number; begun: number } {
  const earlier = new Set(before);
  const stated = now.reduce((n, entry) => (earlier.has(entry) ? n + 1 : n), 0);
  return { stated, begun: now.length - stated };
}

/** How far the answers are that would have a source lose most of what it holds. */
export interface ShrinkState {
  /** Whether the latest of them is believed: what it lacks ends. */
  confirmed: boolean;
  /** How many in a row agree, the latest included. */
  answers: number;
  /** When the first of these came. */
  agreedSince: string;
  /** When the first came that is held back, whether or not the later ones agree with it. */
  since: string;
  /** When the latest came. */
  latest: string;
}

/** The earliest that a shrink can be confirmed which is not yet, by a source asked every `everySec`. */
export function confirmedFrom(
  { answers, agreedSince, latest }: ShrinkState,
  everySec: number,
): string {
  const more = Math.max(1, SHRINK_CONFIRM_ANSWERS - answers);
  return new Date(
    Math.max(
      Date.parse(agreedSince) + SHRINK_CONFIRM_SEC * 1000,
      Date.parse(latest) + more * everySec * 1000,
    ),
  ).toISOString();
}

/**
 * Notes a complete answer that lacks most of what is stored of `sourceId`, and says
 * whether to believe it.
 *
 * The doubt is about one step: from what is stored to what is listed now. It may be the
 * same list, moved on, or a cut one, another one, or none at all. What dispels it is that
 * the publisher goes on with this list as it would with any other. So each answer is
 * measured by the one before it, which `agrees` does by the rule for an answer nobody
 * doubts: a few entries more or less are how a list lives, and only an answer that could
 * not have followed the last one begins the count anew. Once
 * {@link SHRINK_CONFIRM_ANSWERS} have agreed one after the other for
 * {@link SHRINK_CONFIRM_SEC}, the latest is believed.
 *
 * An answer is counted once, however often it is read (`answeredAt`), and only beside
 * those of the same `baseline`: what they are of, and under which approval they came. The run stays until {@link clearShrink}, so a publication that fails after the
 * answer was believed is tried again at the next poll.
 */
export async function noteShrink(
  db: Sql,
  sourceId: string,
  scope: ShrinkScope,
  poll: {
    baseline: string;
    answer: Listing;
    answeredAt: string;
    agrees: (before: Listing) => boolean;
    /** The endpoints it is an answer of. */
    roles?: readonly string[];
    /** What the status of the source says as long as it is held back. */
    reason?: (state: ShrinkState) => string;
  },
): Promise<ShrinkState> {
  const { baseline, answer, answeredAt, roles = [] } = poll;
  const at = Date.parse(answeredAt);
  const [pending] = await db<
    (Listing & { answers: number; since: Date; agreedSince: Date; latest: Date })[]
  >`
    SELECT entries, listed, answers, since, agreed_since AS "agreedSince",
           answered_at AS latest
      FROM conditions.source_shrink
     WHERE source_id = ${sourceId} AND scope = ${scope} AND baseline = ${baseline} FOR UPDATE`;
  const stateOf = (answers: number, since: Date, agreedSince: Date, latest: Date): ShrinkState => ({
    confirmed: hasLasted(answers, agreedSince.getTime(), latest.getTime()),
    answers,
    since: since.toISOString(),
    agreedSince: agreedSince.toISOString(),
    latest: latest.toISOString(),
  });
  if (pending?.latest.getTime() === at)
    return stateOf(pending.answers, pending.since, pending.agreedSince, pending.latest);
  // One from before the last is of a clock set back since, which the time cannot be counted by.
  const goesOn = pending !== undefined && at > pending.latest.getTime() && poll.agrees(pending);
  const now = new Date(at);
  const state = stateOf(
    goesOn ? pending.answers + 1 : 1,
    pending !== undefined && pending.since.getTime() <= at ? pending.since : now,
    goesOn ? pending.agreedSince : now,
    now,
  );
  await db`
    INSERT INTO conditions.source_shrink
      (source_id, scope, baseline, roles, reason, since, agreed_since, answered_at, answers,
       entries, listed)
    VALUES (${sourceId}, ${scope}, ${baseline}, ${roles as string[]}, ${poll.reason?.(state) ?? null},
            ${state.since}, ${state.agreedSince}, ${state.latest}, ${state.answers},
            ${answer.entries as string[]}::bigint[], ${answer.listed})
    ON CONFLICT (source_id, scope) DO UPDATE SET
      baseline = excluded.baseline, roles = excluded.roles, reason = excluded.reason,
      since = excluded.since, agreed_since = excluded.agreed_since,
      answered_at = excluded.answered_at, answers = excluded.answers,
      entries = excluded.entries, listed = excluded.listed`;
  return state;
}

/** Forgets what is held back of `sourceId`: it was believed, or an answer came that needs no belief. */
export async function clearShrink(db: Sql, sourceId: string, scope: ShrinkScope): Promise<void> {
  await db`DELETE FROM conditions.source_shrink WHERE source_id = ${sourceId} AND scope = ${scope}`;
}

/**
 * The same once the endpoints it is an answer of have `answered` again, each of them. Returns
 * what is still held back where another endpoint answered alone.
 */
export async function settleShrink(
  db: Sql,
  sourceId: string,
  scope: ShrinkScope,
  answered: readonly string[],
): Promise<string | undefined> {
  const [row] = await db<{ reason: string | null }[]>`
    WITH over AS (
      DELETE FROM conditions.source_shrink
       WHERE source_id = ${sourceId} AND scope = ${scope}
         AND roles <@ ${answered as string[]}::text[])
    SELECT reason FROM conditions.source_shrink
     WHERE source_id = ${sourceId} AND scope = ${scope}
       AND NOT roles <@ ${answered as string[]}::text[]`;
  return row?.reason ?? undefined;
}
