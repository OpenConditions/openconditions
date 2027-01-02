import type { DecodedRecords, RecordDraft } from "@openconditions/ingest-framework";
import type { Registry } from "@openconditions/model";
import {
  carriedUntil,
  earlierDeadline,
  entryOf,
  moveDeadlines,
  type SourcePublication,
  type WriteSummary,
} from "@openconditions/storage";
import { besideUnreadParts, type PartlyUnread } from "./unread-parts.js";

/**
 * What becomes of the stored records of a whole answer some of whose entries nobody can read.
 *
 * Such an entry is listed all the same, so nothing has ended because of it. One that names its
 * record keeps that as it was last read, for as long as the publisher lists it. Every other
 * record the answer lacks has ended, unless it may be one of the entries that do not say which
 * record they are of. It may be if it went missing just as more such entries came, and stays
 * until it is named again, until no such entry is left, or for a limited time. That time has
 * to outlast what it takes to mend a reader, and no more, since some of these records are gone
 * and nobody can tell which.
 */

type Kept = "situation" | "feature";

const DAY_MS = 86_400_000;

/**
 * For how long a record stands that no entry names. Of events, some are over every day, so it
 * is no longer than a weekend on which a format changed and nobody was there to read it. A
 * place is there for years, and a week is what an operator that is missing from a shared list
 * has as well.
 */
const MISSING_MS: Readonly<Record<Kept, number>> = { situation: 3 * DAY_MS, feature: 7 * DAY_MS };

/** What an answer lists and nobody could read. */
export interface Unread {
  entries: number;
  ids: ReadonlySet<string>;
  unnamed: number;
  /** The source's own ids of records that may be one part of a situation among others. */
  parts: ReadonlySet<string>;
  /** The records the answer says have ended, a CAP message with each of its hazards (`#2` and on). */
  settled: ReadonlySet<string>;
  /** The situations read from it that nobody could place. */
  unplaced?: ReadonlySet<string>;
  /** Until when what is kept for an entry stands, where the format gives its records a time. */
  expiresAt?: string;
}

export const NOTHING_UNREAD: Unread = {
  entries: 0,
  ids: new Set(),
  unnamed: 0,
  parts: new Set(),
  settled: new Set(),
};

/** The unread entries of a decode, and the situations read from it that nobody could place. */
export function unreadOf(
  { unread }: Pick<DecodedRecords, "unread">,
  unplaced: readonly string[] = [],
): Unread {
  if (unread === undefined && unplaced.length === 0) return NOTHING_UNREAD;
  const { entries = 0, ids = [], unnamed = 0, parts = [], settled = [], expiresAt } = unread ?? {};
  return {
    entries: entries + unplaced.length,
    ids: new Set([...ids, ...unplaced]),
    unnamed,
    parts: new Set(parts),
    settled: new Set(settled),
    unplaced: new Set(unplaced),
    ...(expiresAt === undefined ? {} : { expiresAt }),
  };
}

/** What a poll writes of a class, and what stands beside it. */
export interface KeptRecords {
  /** What is to be written: the answer's drafts, with the stored parts of them nobody could read. */
  drafts: readonly RecordDraft[];
  /** Whether any of them is more than the answer says. */
  composed: boolean;
  /** Absent from the drafts, they have not ended. */
  retained: ReadonlySet<string>;
  /**
   * Notes what stands once the answer is written, and says so for the status; undefined where
   * nothing does.
   */
  note(summary: WriteSummary): Promise<string | undefined>;
}

/**
 * Decides what of a class stands although the answer's drafts lack it, before they are
 * written. Runs in the publication's transaction, under the source's lock. Of an answer that
 * does not hold the class `whole` nothing is missing, and only what its entries name is kept
 * from lapsing.
 */
export async function keepUnread(
  publication: SourcePublication,
  sourceId: string,
  cls: Kept,
  {
    drafts: read,
    registry,
    offers = [],
    left = [],
    unread,
    whole,
    stable,
    now,
  }: {
    drafts: readonly RecordDraft[];
    registry: Registry;
    offers?: readonly RecordDraft[];
    /** The ids of entries that were read and left out. */
    left?: readonly string[];
    unread: Unread;
    whole: boolean;
    /** Whether an id stands for the same thing from one answer to the next. */
    stable: boolean;
    now: string;
  },
): Promise<KeptRecords> {
  const { tx } = publication;
  const at = Date.parse(now);
  const stored = async (ids?: readonly string[]) =>
    new Map(
      (
        await tx<{ id: string; until: Date | null }[]>`
          SELECT id, expires_at AS until FROM conditions.${tx(cls)}
           WHERE source_id = ${sourceId} AND tombstoned_at IS NULL
             ${ids === undefined ? tx`` : tx`AND id = ANY(${ids as string[]}::text[])`}`
      ).map(({ id, until }) => [id, until]),
    );
  // Every entry of most answers can be read, and then there is nothing to compare.
  const held = unread.entries > 0 ? await stored() : new Map<string, Date | null>();
  const [before] = await tx<
    { unnamed: number; since: Date | null; missing: string[]; at: Date[] }[]
  >`
    SELECT unnamed, since, missing::text[] AS missing, missed_at AS at
      FROM conditions.source_unread WHERE source_id = ${sourceId}`;
  const missingSince = new Map(
    before?.missing.map((entry, i) => [entry, Math.min(before.at[i]?.getTime() ?? at, at)]),
  );
  // An id that the publisher renews says nothing of what is stored under the one before it.
  const unnamed =
    unread.unnamed + (stable ? 0 : [...unread.ids].filter((id) => !held.has(id)).length);

  // Of a situation whose records it knows, an answer names no more than the unread ones of them.
  const ofParts = cls === "situation" && unread.parts.size > 0;
  const { drafts, holding }: PartlyUnread = ofParts
    ? await besideUnreadParts(publication, sourceId, read, { unread, whole, registry, at })
    : { drafts: read, holding: new Set() };
  const names = (id: string) =>
    holding.has(id) || (unread.ids.has(id) && (!ofParts || unread.unplaced?.has(id) === true));
  const ended = (id: string) =>
    unread.settled.has(id) || unread.settled.has(id.replace(/#\d+$/, ""));
  const drafted = new Set(drafts.map((draft) => String(draft["id"])));
  const accounted = new Set([...drafted, ...left]);
  const named = new Set(holding);
  const missing = new Map<string, { entry: string; since: number }>();
  for (const [id, until] of held) {
    if (accounted.has(id)) continue;
    // One past its own end is over, whatever its entry says now. Where each answer gives its
    // records a time of their own, an entry that names one gives it that again.
    const past = until !== null && until.getTime() <= at;
    if (past && (unread.expiresAt === undefined || !names(id))) continue;
    if (names(id)) {
      named.add(id);
      continue;
    }
    if (!whole || unnamed === 0 || ended(id)) continue;
    const entry = entryOf(id);
    const since = missingSince.get(entry) ?? (unnamed > (before?.unnamed ?? 0) ? at : undefined);
    if (since !== undefined && at - since < MISSING_MS[cls]) missing.set(id, { entry, since });
  }

  const retained = new Set([...named, ...missing.keys()].filter((id) => !drafted.has(id)));
  const { expiresAt } = unread;
  if (expiresAt !== undefined) {
    const until = Date.parse(expiresAt);
    await moveDeadlines(
      publication,
      sourceId,
      cls,
      [...named, ...missing.keys()].flatMap((id) => {
        const own = held.get(id);
        return own != null && own.getTime() < until ? [{ key: id, expiresAt }] : [];
      }),
    );
  }
  if (cls === "feature" && retained.size > 0) {
    for (const id of await keepPrices(publication, sourceId, [...retained], offers))
      retained.add(id);
  }

  return {
    drafts,
    composed: holding.size > 0,
    retained,
    async note({ rejected }) {
      // A draft the model refuses is an entry of a record it names, too.
      const refused = rejected.flatMap((r) => (r.class === cls && r.id ? [r.id] : []));
      if (refused.length > 0) for (const id of (await stored(refused)).keys()) named.add(id);
      // What is missing is counted from one whole answer to the next.
      const marks = whole
        ? [...missing.values()]
        : [...missingSince].map(([entry, since]) => ({ entry, since }));
      const others = whole ? unnamed : (before?.unnamed ?? 0);
      const since = named.size + marks.length === 0 ? null : (before?.since ?? new Date(at));
      if (since !== null || others > 0) {
        await tx`
          INSERT INTO conditions.source_unread (source_id, unnamed, since, missing, missed_at)
          VALUES (${sourceId}, ${others}, ${since}, ${marks.map((m) => m.entry)}::bigint[],
                  ${marks.map((m) => new Date(m.since).toISOString())}::timestamptz[])
          ON CONFLICT (source_id) DO UPDATE SET unnamed = excluded.unnamed, since = excluded.since,
            missing = excluded.missing, missed_at = excluded.missed_at`;
      } else if (before) {
        await tx`DELETE FROM conditions.source_unread WHERE source_id = ${sourceId}`;
      }
      if (since === null || named.size + missing.size === 0) return undefined;
      const entries = unread.entries + refused.length;
      const until = new Date(Math.max(...marks.map((m) => m.since)) + MISSING_MS[cls]);
      return [
        `${entries} ${entries === 1 ? "entry" : "entries"} of the answer cannot be read`,
        ...(named.size > 0
          ? [`${named.size} stored ${cls}(s) they name stand as they were last read`]
          : []),
        ...(missing.size > 0
          ? [
              `${missing.size} ${named.size > 0 ? "more" : `stored ${cls}(s)`} it does not name may be ` +
                `among them and stand until ${until.toISOString()} at the latest`,
            ]
          : []),
      ]
        .join("; ")
        .concat(` (since ${since.toISOString()})`);
    },
  };
}

/**
 * Keeps the prices of sites that stand though their entry cannot be read. A price says what
 * something costs now, so it lapses as that of a source that stopped does.
 */
async function keepPrices(
  publication: SourcePublication,
  sourceId: string,
  sites: readonly string[],
  offers: readonly RecordDraft[],
): Promise<string[]> {
  const stated = offers.map((offer) => String(offer["id"]));
  const kept = await publication.tx<{ id: string; until: Date | null }[]>`
    SELECT id, expires_at AS until FROM conditions.offer
     WHERE source_id = ${sourceId} AND tombstoned_at IS NULL
       AND subject_id = ANY(${sites as string[]}::text[])
       AND NOT id = ANY(${stated}::text[])`;
  if (kept.length === 0) return [];
  const until = await carriedUntil(publication.tx, sourceId, "offer");
  if (until !== undefined) {
    await moveDeadlines(
      publication,
      sourceId,
      "offer",
      kept.map((offer) => ({ key: offer.id, expiresAt: earlierDeadline(offer.until, until) })),
    );
  }
  return kept.map(({ id }) => id);
}
