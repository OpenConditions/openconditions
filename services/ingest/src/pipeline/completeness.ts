import { coreLog } from "@openconditions/core/server";
import {
  type CompletenessFacts,
  type OutputFacts,
  type SlotDescriptor,
  slotFacts,
} from "@openconditions/importer-contract";
import type { CatalogFeed, RecordDraft } from "@openconditions/ingest-framework";
import { noteShrink } from "@openconditions/storage";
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

/** How many stored records a snapshot would end, and begin in their place. One past its own expiry has ended already. */
interface Turnover {
  held: number;
  /** Of the held ones, those the snapshot names again. */
  stated: number;
  begun: number;
}

async function turnoverOf(
  { deps: { sql, now }, src }: PollContext,
  cls: keyof typeof LEAST_REPLACED,
  drafts: readonly RecordDraft[],
  settledIds: readonly string[],
): Promise<Turnover> {
  const ids = new Set(drafts.map((draft) => String(draft["id"])));
  const drafted = ids.size;
  for (const id of settledIds) ids.add(id);
  const [row] = await sql<{ held: number; stated: number; begun: number }[]>`
    SELECT count(*)::int AS held, count(*) FILTER (WHERE id = ANY(${[...ids]}::text[]))::int AS stated
      FROM conditions.${sql(cls)}
     WHERE source_id = ${src.id} AND tombstoned_at IS NULL
       AND (expires_at IS NULL OR expires_at > ${now()}::timestamptz)`;
  const { held = 0, stated = 0 } = row ?? {};
  return { held, stated, begun: Math.max(0, drafted - stated) };
}

/** Whether a source's ids stand for the same things from one answer to the next. */
export const keepsIds = (slot: SlotDescriptor, feed: Pick<CatalogFeed, "renewsIds">): boolean =>
  slotFacts(slot).completeness.ids === "stable" && feed.renewsIds !== true;

/**
 * Why a snapshot that is whole is held back all the same (`why`), or that enough polls
 * have confirmed what it changes (`confirmed`). It is held back where it lists nothing, or hardly anything, of what the source had, or
 * it puts other ids in the place of more than half of what is stored, which a
 * count cannot see: another publication in the place of the reviewed one, or the
 * same things renumbered. Records it lists and nobody can read stand for such others,
 * for they may be the very ones it seems to lack. It is published once consecutive
 * complete polls have kept stating it for long enough ({@link noteShrink}).
 * Explicit ends, a record's own expiry, and the end of a few records among many
 * are never held back.
 */
export async function heldBack(
  poll: PollContext,
  slot: SlotDescriptor,
  cls: keyof typeof LEAST_REPLACED,
  what: string,
  drafts: readonly RecordDraft[],
  { unread, settled = 0, settledIds = [], accounted = false }: AlsoListed,
): Promise<{ why?: string; confirmed?: true }> {
  const { src, deps } = poll;
  const { held, stated, begun } = await turnoverOf(poll, cls, drafts, settledIds);
  if (held === 0) return {};
  const last = await lastPublication(deps.sql, src.id);
  const previous = last.count ?? 0;
  const listed = drafts.length + settled;
  const ratio = accounted ? 0 : shrinkRatioOf(slot);
  const stable = keepsIds(slot, src);
  const lacked = held - stated;
  // Places stay as they are. Events come and go beside the ones a publisher never
  // writes readably, so of those only more of them than before say anything.
  const unseen = cls === "feature" ? unread : Math.max(0, unread - last.unread);
  const replaced = Math.min(lacked, unseen + (stable ? begun : 0));
  const unseenMost = 2 * Math.min(lacked, unseen) > held;
  let text: string;
  // What has to be the same from one of the polls to the next.
  let evidence: Parameters<typeof noteShrink>[3]["evidence"];
  // A renewed ID is not a stable signal. These feeds confirm only the count.
  const ids = stable ? [...new Set(drafts.map((draft) => String(draft["id"])))].sort() : null;
  if (previous > 0 && listed <= previous * ratio) {
    text = `${what} feed shrank from ${previous} to ${listed} ${cls}s (tripwire ratio ${ratio}`;
    evidence = ["count", listed, previous, ids];
  } else if (replaced >= (unseenMost ? 2 : LEAST_REPLACED[cls]) && 2 * replaced > held) {
    const others = unseen > 0 ? `${unseen} more that nobody can read` : `${begun} others`;
    const why = unseen > 0 ? "they may be the ones it lacks" : "turnover of ids";
    text = `${what} feed states ${stated} of the ${held} stored ${cls}s and ${others} (${why}`;
    evidence = stable ? ["turnover", stated, held, ids] : ["unread"];
  } else return {};
  const { approvalEpoch, generation } = poll.attempt.permit;
  const shrink = await poll.attempt.commit((tx) =>
    noteShrink(tx, src.id, "records", {
      stated: Math.min(listed, held),
      held,
      now: deps.now(),
      evidence: [cls, last.revision, approvalEpoch, generation, ...evidence],
    }),
  );
  if (!shrink.confirmed) {
    return {
      why:
        `${text}, ${shrink.polls} poll(s) in a row) — skipping the write to avoid a ` +
        "suspected partial-failure wipe",
    };
  }
  coreLog.warn(
    `[ingest] ${src.id}: ${shrink.polls} complete polls since ${shrink.since} state ` +
      `${stated} of ${held} records; publishing the change`,
  );
  return { confirmed: true };
}
