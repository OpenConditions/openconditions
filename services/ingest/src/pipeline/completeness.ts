import { coreLog } from "@openconditions/core/server";
import {
  type CompletenessFacts,
  type OutputFacts,
  type SlotDescriptor,
  slotFacts,
} from "@openconditions/importer-contract";
import type { CatalogFeed, RecordDraft } from "@openconditions/ingest-framework";
import {
  confirmedFrom,
  entriesBetween,
  entryOf,
  type Listing,
  noteShrink,
  type ShrinkState,
} from "@openconditions/storage";
import { pollTickSec, vouchingRoles } from "./roles.js";
import type { PollContext } from "./run-types.js";
import { lastPublication } from "./source-status.js";

/**
 * What a poll may conclude from what its answer lacks, decided here alone. A
 * stored record ends by its absence only where the format's absence policy
 * allows it, the decode says what that policy asks it to say, and nothing casts
 * doubt on the answers it was made of. An explicit end, an expiry or an erasure
 * is no conclusion from absence and passes none of this.
 */

/** The classes of a poll's records that hold all there is. */
export interface Whole {
  situations: boolean;
  features: boolean;
  offers: boolean;
  /** Every change-only state the source publishes: one that is not among them has ended. */
  states: boolean;
}

export const NOTHING_WHOLE: Whole = {
  situations: false,
  features: false,
  offers: false,
  states: false,
};

/** What of a decode says how much of its source it holds. */
type Statements = Pick<
  OutputFacts,
  | "featuresComplete"
  | "situationsComplete"
  | "publication"
  | "qualification"
  | "truncated"
  | "offersNamedOnly"
>;

/** What the acquisition proves, beside what the decode says. */
interface Acquired {
  /** Why the answers may not hold every record there is; absent, nothing says so. */
  incomplete?: string | undefined;
  /** Every role that states readings answered. */
  statesComplete: boolean;
  /** The feed's own policy, and whether its snapshot is whole. */
  feed: Pick<CatalogFeed, "snapshot" | "endpoints">;
}

/** Whether a class is whole by a policy and what the decode says of that class. */
function claimed(policy: CompletenessFacts["absence"], stated: boolean | undefined): boolean {
  switch (policy) {
    case "kept":
      return false;
    case "stated":
      return stated === true;
    case "ends":
    case "qualified":
      return stated !== false;
  }
}

/** One class said twice: whole only if neither says that it is not. */
const both = (a: boolean | undefined, b: boolean | undefined): boolean | undefined =>
  a === false || b === false ? false : (a ?? b);

/** Whether the decode's answer is the very publication an operator reviewed, and the feed names one. */
export const isReviewed = (
  feed: Pick<CatalogFeed, "endpoints">,
  { qualification }: Pick<Statements, "qualification">,
): boolean =>
  qualification === "reviewed" &&
  Object.values(feed.endpoints).some(({ geofa }) => geofa?.qualification !== undefined);

/** Why nothing may be concluded from what the answers of a poll lack, if that is so. */
function doubtOf(
  { snapshot }: Pick<CatalogFeed, "snapshot">,
  { truncated }: Pick<Statements, "truncated">,
  incomplete: string | undefined,
): string | undefined {
  if (incomplete !== undefined) return incomplete;
  if (truncated === true) return "the publisher cut its answer";
  return snapshot?.completeness === "partial" ? "the feed never lists all it has" : undefined;
}

/** A reporting measurement site can restate all of its channel definitions
 * without asserting anything about sites that did not report. */
export function completeFlowSeries(said: Statements, acquired: Acquired): boolean {
  return (
    acquired.statesComplete &&
    doubtOf(acquired.feed, said, acquired.incomplete) === undefined &&
    both(said.featuresComplete, said.publication?.featuresComplete) !== false &&
    said.publication?.statesComplete !== false
  );
}

/** The classes a poll's decode holds whole. */
export function wholeOf(slot: SlotDescriptor, said: Statements, acquired: Acquired): Whole {
  const { absence } = slotFacts(slot).completeness;
  const { feed, incomplete, statesComplete } = acquired;
  if (doubtOf(feed, said, incomplete) !== undefined) return NOTHING_WHOLE;
  if (absence === "qualified" && !isReviewed(feed, said)) return NOTHING_WHOLE;
  const { publication } = said;
  const features = both(said.featuresComplete, publication?.featuresComplete);
  // Silence about what belongs to the sites claims no more than is said of the sites.
  const beside = (stated = features === false ? false : undefined) => claimed(absence, stated);
  return {
    situations: claimed(absence, said.situationsComplete),
    features: claimed(absence, features),
    offers: beside(publication?.offersComplete),
    states: statesComplete && beside(publication?.statesComplete),
  };
}

/**
 * Ratio (0-1) of a feed's previous `source_status.last_row_count` that
 * its fresh count must exceed, or the write is skipped as a suspected
 * partial-failure wipe rather than applied, until consecutive complete polls
 * have kept stating the shrink for long enough (see {@link heldBack}).
 * Default 0: conservative, only guards the unambiguous drop-to-zero case (a
 * fresh count of exactly 0 while the previous cycle had rows) — a feed whose
 * count merely shrinks while staying above zero is written as-is, since a
 * smaller-but-nonempty count is often a legitimate falling event count, not a
 * partial parse. Raise it (e.g. "0.1") via env to also guard partial drops.
 * A `""` value (Compose's `${VAR:-}` unset-injection) is treated as absent,
 * matching the repo's other env-tunable readers (see guardOptionsFromEnv).
 * Read fresh on every call (same per-call env-read path as
 * `guardOptionsFromEnv`), not cached at module load, so the env var takes
 * effect without a process restart.
 */
function shrinkTripwireRatioFromEnv(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env["OPENCONDITIONS_SHRINK_TRIPWIRE_RATIO"];
  if (raw == null || raw === "") return 0;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : 0;
}

/** As {@link shrinkTripwireRatioFromEnv}, and at least this of a format that does not show a cut. */
const UNMARKED_SHRINK_RATIO = 0.5;

/** The share of what a slot published before that its next answer has to exceed. */
export function shrinkRatioOf(slot: SlotDescriptor, env?: NodeJS.ProcessEnv): number {
  const ratio = shrinkTripwireRatioFromEnv(env);
  const unmarked = slotFacts(slot).completeness.end === "unmarked";
  return unmarked ? Math.max(ratio, UNMARKED_SHRINK_RATIO) : ratio;
}

/**
 * The fewest records whose replacement at once says anything. Places stay where
 * they are, so two are enough. Events begin and end by themselves, and only many
 * at once are more likely the same ones under other ids.
 */
const LEAST_REPLACED = { feature: 2, situation: 20 } as const;
/** As few are enough where most of what was there may be among what nobody can read. */
const LEAST_UNREAD = 2;

/** An answer beside what was there before it. */
interface Step {
  /** How many were listed before, and how many are now. */
  before: number;
  listed: number;
  /** How many could be named again, how many of them are, and how many others. */
  held: number;
  stated: number;
  begun: number;
  /** How many it lists that nobody can read and that may be the ones it lacks. */
  unseen: number;
}

/** By what a class of a source is judged. */
interface StepRule {
  /** The share of what was listed before that has to be exceeded. */
  ratio: number;
  /** Whether an id stands for the same thing from one answer to the next. */
  stable: boolean;
  /** The fewest whose replacement says anything. */
  least: number;
}

/** What is doubtful of a step: that most is missing, or that others stand in the place of most. */
type Doubt = "count" | "unread" | "ids";

/**
 * Whether an answer may not take the place of what was there before it without more ado: it
 * lists nothing, or hardly anything, of it, or it puts others in the place of more than
 * half, which a count cannot see: another publication in the place of the reviewed one, or
 * the same things renumbered. Entries nobody can read stand for such others, for they may
 * be the very ones it seems to lack. Ids a publisher renews as it goes tell nothing.
 */
function doubtAbout(
  { before, listed, held, stated, begun, unseen }: Step,
  { ratio, stable, least }: StepRule,
): Doubt | undefined {
  if (before > 0 && listed <= before * ratio) return "count";
  const lacked = held - stated;
  const replaced = Math.min(lacked, unseen + (stable ? begun : 0));
  const enough = 2 * Math.min(lacked, unseen) > held ? LEAST_UNREAD : least;
  if (replaced < enough || 2 * replaced <= held) return undefined;
  return unseen > 0 ? "unread" : "ids";
}

/**
 * Whether two answers that are held back list the same, as it goes on: nobody would doubt
 * either of them after the other. A list that lives gains and loses a few entries from one
 * answer to the next, and passes. A list that is cut here and there, that comes and goes,
 * that changes places with another one, or whose every entry has a new id each time does
 * not, in one direction or the other.
 */
export function goesOnAs(before: Listing, now: Listing, rule: StepRule): boolean {
  const follows = (a: Listing, b: Listing) =>
    doubtAbout(
      {
        before: a.listed,
        listed: b.listed,
        held: a.entries.length,
        ...entriesBetween(a.entries, b.entries),
        unseen: Math.max(0, b.unread - a.unread),
      },
      rule,
    ) === undefined;
  return follows(before, now) && follows(now, before);
}

/** What an answer lists besides the records there is a draft of. */
export interface AlsoListed {
  /** How many nobody could read. */
  unread: number;
  /**
   * How many it gives an account of without a draft: one that has ended or is not
   * for the public, or that its licence keeps from others.
   */
  settled?: number;
  /** The ids some of those are stored under. */
  settledIds?: readonly string[];
  /** Whether its reader accounts for every record it read, so that only an answer that lists none says nothing. */
  accounted?: boolean;
}

/** What a snapshot names of the stored records, and how many it would begin in their place. One past its own expiry has ended already. */
async function turnoverOf(
  { deps: { sql, now }, src }: PollContext,
  cls: keyof typeof LEAST_REPLACED,
  drafted: ReadonlySet<string>,
  settledIds: readonly string[],
): Promise<Pick<Step, "held" | "stated" | "begun">> {
  const ids = [...new Set([...drafted, ...settledIds])];
  const [row] = await sql<{ held: number; stated: number }[]>`
    SELECT count(*)::int AS held, count(*) FILTER (WHERE id = ANY(${ids}::text[]))::int AS stated
      FROM conditions.${sql(cls)}
     WHERE source_id = ${src.id} AND tombstoned_at IS NULL
       AND (expires_at IS NULL OR expires_at > ${now()}::timestamptz)`;
  const { held = 0, stated = 0 } = row ?? {};
  return { held, stated, begun: Math.max(0, drafted.size - stated) };
}

/**
 * When the answer came that a poll's records are read from. Where one is read again that
 * no poll has accepted yet, this is no new word of the publisher: of several such, the
 * oldest counts.
 */
function answeredAt({ src, deps: { roles }, attempt }: PollContext): string {
  const waiting = vouchingRoles(src, "records").flatMap((role) =>
    roles?.unaccepted[role] === undefined ? [] : (roles.lastFetchedAt[role] ?? []),
  );
  return waiting.length > 0 ? new Date(Math.min(...waiting)).toISOString() : attempt.at;
}

/** Whether a source's ids stand for the same things from one answer to the next. */
export const keepsIds = (slot: SlotDescriptor, feed: Pick<CatalogFeed, "renewsIds">): boolean =>
  slotFacts(slot).completeness.ids === "stable" && feed.renewsIds !== true;

/**
 * Why a snapshot that is whole is held back all the same (`why`), or that enough answers
 * agree on what it changes (`confirmed`). It is held back where it raises a doubt about the step from what is stored
 * ({@link doubtAbout}), until the publisher has gone on with the same list for long enough
 * ({@link noteShrink}, {@link goesOnAs}). Explicit ends, a record's own expiry, and the end
 * of a few records among many are never held back.
 *
 * Nothing of it is taken in meanwhile, its new records neither. Where others stand for the
 * ones it lacks, these others are the doubtful part: of a list that was renumbered every
 * event would be shown twice, and of one served by mistake things that do not exist, which
 * then could not leave at once when the right list is back.
 */
export async function heldBack(
  poll: PollContext,
  slot: SlotDescriptor,
  cls: keyof typeof LEAST_REPLACED,
  what: string,
  drafts: readonly RecordDraft[],
  { unread, settled = 0, settledIds = [], accounted = false }: AlsoListed,
): Promise<{ why?: string; confirmed?: true }> {
  const { src, deps, attempt } = poll;
  const drafted = new Set(drafts.map((draft) => String(draft["id"])));
  const turnover = await turnoverOf(poll, cls, drafted, settledIds);
  const { held, stated, begun } = turnover;
  if (held === 0) return {};
  const last = await lastPublication(deps.sql, src.id);
  const before = last.count ?? 0;
  const listed = drafts.length + settled;
  // Places stay as they are. Events come and go beside the ones a publisher never
  // writes readably, so of those only more of them than before say anything.
  const unseen = cls === "feature" ? unread : Math.max(0, unread - last.unread);
  const rule: StepRule = {
    ratio: accounted ? 0 : shrinkRatioOf(slot),
    stable: keepsIds(slot, src),
    least: LEAST_REPLACED[cls],
  };
  const doubt = doubtAbout({ ...turnover, before, listed, unseen }, rule);
  if (doubt === undefined) return {};
  const { approvalEpoch, generation } = attempt.permit;
  const answer = {
    entries: [...new Set([...drafted, ...settledIds])].map(entryOf),
    listed,
    unread,
  };
  const shrink = await attempt.commit((tx) =>
    noteShrink(tx, src.id, "records", {
      // Whatever changes the stored records is an answer that was believed, and ends the run
      // (`upsertSourceStatus`). Readings and prices that are published meanwhile do not.
      baseline: [cls, approvalEpoch, generation].join(":"),
      answer,
      answeredAt: answeredAt(poll),
      agrees: (earlier) => goesOnAs(earlier, answer, rule),
    }),
  );
  if (shrink.confirmed) {
    coreLog.warn(
      `[ingest] ${src.id}: ${shrink.answers} complete answers since ${shrink.agreedSince} agree ` +
        `and state ${stated} of ${held} records; publishing the change`,
    );
    return { confirmed: true };
  }
  const text = {
    count: `${what} feed shrank from ${before} to ${listed} ${cls}s (tripwire ratio ${rule.ratio}`,
    unread:
      `${what} feed states ${stated} of the ${held} stored ${cls}s and ${unseen} more that ` +
      "nobody can read (they may be the ones it lacks",
    ids:
      `${what} feed states ${stated} of the ${held} stored ${cls}s and ${begun} others ` +
      "(turnover of ids",
  }[doubt];
  return { why: `${text}, ${heldText(shrink, src)}), so nothing of it is stored` };
}

/** Since when something is held back, by how many answers, and until when at the earliest. */
export function heldText(shrink: ShrinkState, src: Pick<CatalogFeed, "cadenceSec">): string {
  const from = confirmedFrom(shrink, pollTickSec(src.cadenceSec));
  return (
    `${shrink.answers} answer(s) in a row agree, held back since ${shrink.since}, ` +
    `until ${from} at the earliest`
  );
}
