import { CROWD_SOURCE_ID } from "@openconditions/core";
import { isFusedSourceId } from "@openconditions/model";
import {
  advanceInstanceRevision,
  endDirectWork,
  lockInstanceRevision,
} from "@openconditions/storage";
import type postgres from "postgres";

/**
 * Who speaks for a source here: this instance's own collection or one named
 * peer, for the whole source and every id it is known by. The operator
 * chooses, and nothing else ever changes the choice: a peer that fails,
 * withdraws or denies leaves a gap, not another origin.
 */

type Tx = postgres.TransactionSql;

/**
 * Whether an id names what every instance makes for itself: the reports of
 * its crowd and what it fuses. No origin is ever chosen for one.
 */
export const isReservedSourceId = (id: string): boolean =>
  id === CROWD_SOURCE_ID || isFusedSourceId(id);

/**
 * Reasons after which nothing received under a grant is kept: its rights are
 * gone, or nobody can tell of erasures in it any more, since the publisher's
 * history was replaced, it forgot the grant, or it is trusted here no longer.
 * After any other the publisher is still asked for erasures.
 */
export const PURGED_REASONS = ["withdrawn", "restored", "unknown", "untrusted"] as const;

const purges = (reason: string) => (PURGED_REASONS as readonly string[]).includes(reason);

/**
 * Closes grants, which hides what they hold in the same statement. One closed
 * before is closed again for a reason that leaves nothing of it. What is left
 * is deleted in batches afterwards ({@link reclaimReceived}).
 */
export async function closeGrants(
  tx: Tx,
  refs: readonly number[],
  reason: string,
  now: string,
): Promise<void> {
  if (refs.length === 0) return;
  const purge = purges(reason);
  const resetControls = purge && reason !== "withdrawn";
  await tx`
    UPDATE conditions.peer_grant
       SET state = 'closed', reason = ${reason}, closed_at = COALESCE(closed_at, ${now}), walk = NULL,
           history_revision = history_revision + ${purge ? 1 : 0},
           mark_revision = mark_revision + ${purge ? 1 : 0},
           event_version = CASE WHEN NOT ${purge} THEN event_version END,
           event_ordinal = CASE WHEN NOT ${purge} THEN event_ordinal END,
           control_revision = control_revision + ${resetControls ? 1 : 0},
           controls_pending = CASE WHEN ${resetControls} THEN false ELSE controls_pending END,
           control_version = CASE WHEN NOT ${resetControls} THEN control_version END,
           control_ordinal = CASE WHEN NOT ${resetControls} THEN control_ordinal END
     WHERE ref = ANY(${refs as number[]}::bigint[])
       AND (state <> 'closed' OR (${purge} AND reason <> ALL(${[...PURGED_REASONS]}::text[]))
            OR (${resetControls} AND reason='withdrawn'))`;
}

export interface Authority {
  /** Null for this instance's own collection. */
  origin: string | null;
  generation: number;
}

/**
 * Locks the choice for a source against a change until the transaction ends;
 * with `settles`, as one that may have to say that the chosen origin is shown.
 */
export async function heldAuthority(
  tx: Tx,
  sourceId: string,
  { settles = false }: { settles?: boolean } = {},
): Promise<Authority | undefined> {
  // Two aliases finishing concurrently must see one another's completed walks.
  const rows = await tx<
    { source_id: string; origin: string | null; generation: string; transferring: boolean }[]
  >`
    SELECT source_id, origin, generation::text AS generation, shown_generation < generation AS transferring FROM conditions.source_authority
     WHERE ${
       settles
         ? tx`logical_id = (SELECT logical_id FROM conditions.source_authority WHERE source_id = ${sourceId})
       ORDER BY source_id FOR NO KEY UPDATE`
         : tx`source_id = ${sourceId} FOR SHARE`
     }`;
  // The completing page may need every sibling and the displaced grants.
  // Lock them in the same order as erasures, before locking the page's own grant.
  if (settles && rows.some((r) => r.transferring)) {
    await tx`SELECT 1 FROM conditions.peer_grant WHERE source_id=ANY(${rows.map((r) => r.source_id)}::text[]) ORDER BY ref FOR UPDATE`;
  }
  const row = rows.find((r) => r.source_id === sourceId);
  return row === undefined ? undefined : { origin: row.origin, generation: Number(row.generation) };
}

/**
 * Has what is shown of a source follow the choice of its origin once that was
 * read whole (`conditions.settle_authority`). Called with every walk that ends.
 */
export const settleAuthority = (tx: Tx, sourceId: string, now: string) =>
  tx`SELECT conditions.settle_authority(${sourceId}, ${now})`;

/** The ids among `ids` this instance collects itself: a feed it may fetch or ran, or records of its own it still shows. */
async function collectedHere(tx: Tx, ids: readonly string[]): Promise<string[]> {
  const rows = await tx<{ id: string }[]>`
    SELECT q.id FROM unnest(${ids as string[]}::text[]) AS q(id)
     WHERE EXISTS (SELECT 1 FROM conditions.source s JOIN conditions.source_status ss ON ss.source = s.id
                    WHERE s.id = q.id AND s.active)
        OR EXISTS (SELECT 1 FROM conditions.source_approval p
                    WHERE p.source_id = q.id AND p.review IS NOT NULL)
        OR EXISTS (SELECT 1 FROM conditions.situation r WHERE r.source_id = q.id AND r.tombstoned_at IS NULL)
        OR EXISTS (SELECT 1 FROM conditions.feature r WHERE r.source_id = q.id AND r.tombstoned_at IS NULL)
        OR EXISTS (SELECT 1 FROM conditions.offer r WHERE r.source_id = q.id AND r.tombstoned_at IS NULL)
        OR EXISTS (SELECT 1 FROM conditions.observation_latest r WHERE r.source_id = q.id)
     ORDER BY q.id`;
  return rows.map((row) => row.id);
}

export type Claim =
  | { ok: true; generation: number }
  /** Another origin is chosen, or this instance collects the source and nobody chose. */
  | { ok: false; reason: "collected_here" | "other_origin"; by: string };

/** Has the ids count as one source from now on, each read from whom it was. */
async function joinIds(tx: Tx, ids: readonly string[], logicalId: string): Promise<void> {
  await tx`
    UPDATE conditions.source_authority SET logical_id = ${logicalId}
     WHERE source_id = ANY(${ids as string[]}::text[]) AND logical_id <> ${logicalId}`;
}

/**
 * The choice of `origin` for a source its configuration names, by the ids the
 * configuration gives it and no other: what a peer calls its source binds
 * nobody here. A source nobody chose an origin for and this instance does not
 * collect becomes the peer's. One it does collect stays its own until the
 * operator says otherwise. Ids chosen apart before are one source from then on.
 */
export async function claimSource(
  tx: Tx,
  origin: string,
  ids: readonly [string, ...string[]],
  now: string,
): Promise<Claim> {
  if (ids[0] === CROWD_SOURCE_ID) return { ok: true, generation: 0 };
  // takeGrants holds the instance revision across all the choices in this answer.
  const rows = await tx<
    {
      source_id: string;
      logical_id: string;
      origin: string | null;
      generation: string;
      transferring: boolean;
    }[]
  >`
    SELECT source_id, logical_id, origin, generation::text AS generation, shown_generation < generation AS transferring
      FROM conditions.source_authority
     WHERE source_id = ANY(${ids as unknown as string[]}::text[]) ORDER BY source_id FOR UPDATE`;
  const other = rows.find((row) => row.origin !== origin);
  if (other !== undefined) {
    return other.origin === null
      ? { ok: false, reason: "collected_here", by: other.source_id }
      : { ok: false, reason: "other_origin", by: other.origin };
  }
  const chosen = rows.find((row) => row.source_id === ids[0]);
  const free = ids.filter((id) => !rows.some((row) => row.source_id === id));
  const [collected] = await collectedHere(tx, free);
  if (collected !== undefined) return { ok: false, reason: "collected_here", by: collected };
  const generation = Number(chosen?.generation ?? rows[0]?.generation ?? 1);
  const logicalId = chosen?.logical_id ?? ids[0];
  if (free.length > 0) {
    // A name added to a handover waits for the same complete baseline.
    const transferring = rows.some((row) => row.transferring);
    await tx`
      INSERT INTO conditions.source_authority
        (source_id, logical_id, origin, generation, shown_origin, shown_generation, chosen_at, chosen_by)
      SELECT q.id, ${logicalId}, ${origin}, ${generation}, ${transferring ? null : origin}, ${transferring ? 0 : generation}, ${now},
             'configuration'
        FROM unnest(${free}::text[]) AS q(id)`;
    await endDirectWork(tx, free);
    await markOrigin(tx, free);
  }
  await joinIds(tx, await sameSource(tx, ids), logicalId);
  return { ok: true, generation };
}

/** Every id known for the same source as one of `ids`, those included. */
async function sameSource(tx: Tx, ids: readonly string[]): Promise<string[]> {
  const rows = await tx<{ source_id: string }[]>`
    SELECT a.source_id FROM conditions.source_authority a
     WHERE a.source_id = ANY(${ids as string[]}::text[])
        OR a.logical_id IN (SELECT b.logical_id FROM conditions.source_authority b
                             WHERE b.source_id = ANY(${ids as string[]}::text[]))
     ORDER BY a.source_id`;
  return [...new Set([...ids, ...rows.map((row) => row.source_id)])];
}

/** Reflects a change in the approval and tells every process to discard earlier output. */
async function markOrigin(tx: Tx, ids: readonly string[]): Promise<void> {
  await advanceInstanceRevision(tx, { restricts: true });
  // Only an archive built under this choice can be advertised as current.
  await tx`DELETE FROM conditions.archive_file`;
  await tx`
    UPDATE conditions.source_approval
       SET blocked = CASE WHEN conditions.source_is_own(source_id) THEN NULLIF(blocked, 'received')
                          WHEN review IS NOT NULL THEN COALESCE(blocked, 'received')
                          ELSE blocked END
     WHERE source_id = ANY(${ids as string[]}::text[])`;
}

/**
 * Changes who speaks for a source: who fetches it, whose records of it are
 * taken and who passes it on. All of that changes with this commit. Work
 * admitted to fetch it from its publisher ends, a page still on its way was
 * asked for under the earlier choice and lands no more, and the peers it was
 * granted to lose it when this instance does.
 *
 * What is shown changes later: until the new origin has been read whole, the
 * records there were stay, as long as each stands by itself, and nothing
 * extends them any more. This instance's own records and their history stay
 * stored whichever origin is chosen.
 */
export async function switchAuthority(
  sql: postgres.Sql,
  opts: {
    sourceId: string;
    /** Other ids the same source is known by here. */
    aliases?: readonly string[];
    /** Null for this instance's own collection. */
    origin: string | null;
    by: string;
    now: string;
  },
): Promise<{ generation: number; sources: string[]; changed: boolean }> {
  const reserved = [opts.sourceId, ...(opts.aliases ?? [])].find(isReservedSourceId);
  if (reserved !== undefined) {
    throw new TypeError(`${reserved} is each instance's own: no origin is chosen for it`);
  }
  return sql.begin(async (tx) => {
    await lockInstanceRevision(tx);
    const sources = await sameSource(tx, [opts.sourceId, ...(opts.aliases ?? [])]);
    const rows = await tx<
      { source_id: string; logical_id: string; origin: string | null; generation: string }[]
    >`
      SELECT source_id, logical_id, origin, generation::text AS generation
        FROM conditions.source_authority WHERE source_id = ANY(${sources}::text[])`;
    const held = new Map(rows.map((row) => [row.source_id, row]));
    // A name first joined on return must also wait for a new local poll,
    // even if its own records were previously visible under a separate choice.
    const handback = opts.origin === null && rows.some((row) => row.origin !== null);
    const moved = handback
      ? sources
      : sources.filter((id) => (held.get(id)?.origin ?? null) !== opts.origin);
    const unnamed = sources.filter((id) => !held.has(id) && !moved.includes(id));
    const apart = rows.some((row) => row.logical_id !== opts.sourceId);
    const last = rows.reduce((max, row) => Math.max(max, Number(row.generation)), 0);
    if (moved.length === 0 && unnamed.length === 0 && !apart) {
      return { generation: last, sources, changed: false };
    }
    // The revision serializes choices. A local poll settles what is shown under
    // its approval, so take approvals and attempts before writing the choice.
    // Lock aliases in the same order as both local and received settlement.
    if (moved.length > 0) await endDirectWork(tx, moved);
    const locked = await tx<
      { shown_origin: string | null }[]
    >`SELECT shown_origin FROM conditions.source_authority
      WHERE source_id = ANY(${sources}::text[]) ORDER BY source_id FOR NO KEY UPDATE`;
    const generation = moved.length > 0 ? last + 1 : Math.max(last, 1);
    await tx`
      INSERT INTO conditions.source_authority
        (source_id, logical_id, origin, generation, shown_generation, chosen_at, chosen_by)
      SELECT q.id, ${opts.sourceId}, ${opts.origin}, ${generation}, ${generation}, ${opts.now}, ${opts.by}
        FROM unnest(${unnamed}::text[]) AS q(id)`;
    await tx`
      INSERT INTO conditions.source_authority
        (source_id, logical_id, origin, generation, chosen_at, chosen_by)
      SELECT q.id, ${opts.sourceId}, ${opts.origin}, ${generation}, ${opts.now}, ${opts.by}
        FROM unnest(${moved}::text[]) AS q(id)
      ON CONFLICT (source_id) DO UPDATE
        SET origin = excluded.origin, generation = excluded.generation,
            required_selections = '{}', chosen_at = excluded.chosen_at, chosen_by = excluded.chosen_by`;
    await joinIds(tx, sources, opts.sourceId);
    const previous = handback && locked.find((row) => row.shown_origin !== null)?.shown_origin;
    if (previous) {
      // Generation zero hides local rows under a new alias without matching
      // any grant ever issued for it. Keep the actual peer grants as they were.
      await tx`UPDATE conditions.source_authority SET shown_origin = ${previous}, shown_generation = 0
        WHERE source_id = ANY(${sources}::text[]) AND shown_origin IS NULL`;
    }
    if (moved.length > 0) {
      await markOrigin(tx, moved);
      // Peers were granted what this instance spoke for.
      await tx`
        UPDATE conditions.federation_grant SET closed_at = ${opts.now}, closed_reason = 'denied'
         WHERE source_id = ANY(${moved}::text[]) AND closed_at IS NULL`;
      // What nothing is shown of has nothing to wait for.
      await closeDisplaced(tx, moved, opts.now);
    }
    return { generation, sources, changed: true };
  }) as Promise<{ generation: number; sources: string[]; changed: boolean }>;
}

/** Closes the grants of the sources that neither are shown nor may ever be: those of an earlier choice. */
async function closeDisplaced(tx: Tx, ids: readonly string[], now: string): Promise<void> {
  const rows = await tx<{ ref: string }[]>`
    SELECT g.ref::text AS ref FROM conditions.peer_grant g
      JOIN conditions.source_authority a ON a.source_id = g.source_id
     WHERE g.source_id = ANY(${ids as string[]}::text[]) AND g.state <> 'closed'
       AND (g.origin, g.authority_generation) IS DISTINCT FROM (a.origin, a.generation)
       AND (g.state <> 'current'
         OR (g.origin, g.authority_generation) IS DISTINCT FROM (a.shown_origin, a.shown_generation))`;
  await closeGrants(
    tx,
    rows.map((row) => Number(row.ref)),
    "displaced",
    now,
  );
}

/** Sources that may be one source under two names, collected here and received, or received twice. */
export interface SuspectedOverlap {
  sourceId: string;
  origin: string | null;
  otherId: string;
  otherOrigin: string | null;
}

/**
 * Pairs of sources shown side by side that state the same product and
 * operator, or of which a peer says that one is the other. Whether they are
 * one source is for the operator to say: neither proves it, and a peer's word
 * changes nothing here.
 */
export async function suspectedOverlaps(sql: postgres.Sql): Promise<SuspectedOverlap[]> {
  return sql<SuspectedOverlap[]>`
    WITH shown AS (
      SELECT s.id, NULL::text AS origin, s.product, lower(s.operator) AS operator, '[]'::jsonb AS aliases
        FROM conditions.source s WHERE s.active AND NOT conditions.source_is_received(s.id)
      UNION ALL
      SELECT g.source_id, g.origin, g.terms ->> 'product', lower(g.terms ->> 'operator'),
             COALESCE(g.terms -> 'aliases', '[]'::jsonb)
        FROM conditions.peer_grant g WHERE g.state <> 'closed' AND g.source_id <> ${CROWD_SOURCE_ID})
    SELECT DISTINCT a.id AS "sourceId", a.origin, b.id AS "otherId", b.origin AS "otherOrigin"
      FROM shown a JOIN shown b
        ON (a.product = b.product AND a.operator = b.operator AND a.operator <> '')
           OR a.aliases ? b.id OR b.aliases ? a.id
     WHERE a.origin IS NOT NULL AND (a.id, COALESCE(a.origin, '')) <> (b.id, COALESCE(b.origin, ''))
       AND (b.origin IS NULL OR (a.id, a.origin) < (b.id, b.origin))
     ORDER BY 1, 3`;
}
