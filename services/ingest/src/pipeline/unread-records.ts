import type { DecodedRecords, RecordDraft } from "@openconditions/ingest-framework";
import {
  carriedUntil,
  earlierDeadline,
  entryOf,
  moveDeadlines,
  type SourcePublication,
  type WriteSummary,
} from "@openconditions/storage";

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
  /** The records the answer says have ended. */
  settled: ReadonlySet<string>;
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
    ...(expiresAt === undefined ? {} : { expiresAt }),
  };
}

/** Of the records a poll writes, those that stand as they are. */
export interface KeptRecords {
  /** Absent from the answer, they have not ended. */
  retained: ReadonlySet<string>;
  /** Drafts that lack a part nobody could read: what is stored of them stands whole. */
  standing: ReadonlySet<string>;
  /**
   * Notes what stands once the answer is written, and says so for the status; undefined where
   * nothing does.
   */
  note(summary: WriteSummary): Promise<string | undefined>;
}

/** The part of a situation an effect is of, if it is one of `parts`: its id begins with the record's. */
function partOf(effectId: string, parts: ReadonlySet<string>): string | undefined {
  for (let at = effectId.indexOf("/"); at >= 0; at = effectId.indexOf("/", at + 1)) {
    const id = effectId.slice(0, at);
    if (parts.has(id)) return id;
  }
  return undefined;
}

/** The stored situations with an effect of an unread part that their draft lacks, if they have one. */
async function withUnreadPart(
  { tx }: SourcePublication,
  sourceId: string,
  drafts: readonly RecordDraft[],
  parts: ReadonlySet<string>,
): Promise<Set<string>> {
  if (parts.size === 0) return new Set();
  const effects = await tx<{ id: string; effect: string }[]>`
    SELECT s.id, e.effect_id AS effect
      FROM conditions.situation s JOIN conditions.situation_effect e ON e.situation_id = s.id
     WHERE s.source_id = ${sourceId} AND s.tombstoned_at IS NULL`;
  const drafted = new Map(
    drafts.map((draft) => [
      String(draft["id"]),
      new Set(
        ((draft["effects"] ?? []) as { id?: unknown }[]).flatMap(
          ({ id }) => partOf(String(id), parts) ?? [],
        ),
      ),
    ]),
  );
  return new Set(
    effects.flatMap(({ id, effect }) => {
      const part = partOf(effect, parts);
      return part === undefined || drafted.get(id)?.has(part) === true ? [] : [id];
    }),
  );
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
    drafts,
    offers = [],
    left = [],
    unread,
    whole,
    stable,
    now,
  }: {
    drafts: readonly RecordDraft[];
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

  const partial =
    cls === "situation"
      ? await withUnreadPart(publication, sourceId, drafts, unread.parts)
      : new Set<string>();
  const drafted = new Set(drafts.map((draft) => String(draft["id"])));
  const standing = new Set([...partial].filter((id) => drafted.has(id)));
  const accounted = new Set([...drafted, ...left]);
  const named = new Set(standing);
  const missing = new Map<string, { entry: string; since: number }>();
  for (const [id, until] of held) {
    if (accounted.has(id)) continue;
    // One past its own end is over, whatever its entry says now.
    if (until !== null && until.getTime() <= at && unread.expiresAt === undefined) continue;
    if (unread.ids.has(id) || partial.has(id)) {
      named.add(id);
      continue;
    }
    if (!whole || unnamed === 0 || unread.settled.has(id)) continue;
    const entry = entryOf(id);
    const since = missingSince.get(entry) ?? (unnamed > (before?.unnamed ?? 0) ? at : undefined);
    if (since !== undefined && at - since < MISSING_MS[cls]) missing.set(id, { entry, since });
  }

  const retained = new Set([...named, ...missing.keys()].filter((id) => !standing.has(id)));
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
    retained,
    standing,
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
