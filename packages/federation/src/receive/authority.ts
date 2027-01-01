import { isFusedSourceId } from "@openconditions/model";
import type postgres from "postgres";
import { CROWD_SOURCE_ID } from "../publish/grants.js";

/**
 * Which origin a source is read from here: this instance's own collection or
 * one named peer, for the whole source and every id it is known by. The
 * operator chooses, and nothing else ever changes the choice: a peer that
 * fails, withdraws or denies leaves a gap, not another origin.
 */

type Tx = postgres.TransactionSql;

/**
 * Whether an id names what every instance makes for itself: the reports of
 * its crowd and what it fuses. No origin is ever chosen for one.
 */
export const isReservedSourceId = (id: string): boolean =>
  id === CROWD_SOURCE_ID || isFusedSourceId(id);

/** Closes grants for a reason of this instance's own, which hides what they hold in the same statement. */
export async function closeGrants(
  tx: Tx,
  refs: readonly number[],
  reason: string,
  now: string,
): Promise<void> {
  if (refs.length === 0) return;
  await tx`
    UPDATE conditions.peer_grant
       SET state = 'closed', reason = ${reason}, closed_at = ${now}, walk = NULL
     WHERE ref = ANY(${refs as number[]}::bigint[]) AND state <> 'closed'`;
}

export interface Authority {
  /** Null for this instance's own collection. */
  origin: string | null;
  generation: number;
}

/** Locks the choice for a source against a change until the transaction ends. */
export async function heldAuthority(tx: Tx, sourceId: string): Promise<Authority | undefined> {
  const [row] = await tx<{ origin: string | null; generation: string }[]>`
    SELECT origin, generation::text AS generation FROM conditions.source_authority
     WHERE source_id = ${sourceId} FOR SHARE`;
  return row === undefined ? undefined : { origin: row.origin, generation: Number(row.generation) };
}

/** Serializes every choice, so two never each see the other's source as free. */
const lockChoices = (tx: Tx) =>
  tx`SELECT pg_advisory_xact_lock(hashtextextended('conditions.source_authority', 0))`;

/** The ids among `ids` this instance collects itself: a feed it runs, or records of its own it still shows. */
async function collectedHere(tx: Tx, ids: readonly string[]): Promise<string[]> {
  const rows = await tx<{ id: string }[]>`
    SELECT q.id FROM unnest(${ids as string[]}::text[]) AS q(id)
     WHERE EXISTS (SELECT 1 FROM conditions.source s JOIN conditions.source_status ss ON ss.source = s.id
                    WHERE s.id = q.id AND s.active)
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

/**
 * The choice of `origin` for a source its configuration names, by the ids the
 * configuration gives it and no other: what a peer calls its source binds
 * nobody here. A source nobody chose an origin for and this instance does not
 * collect becomes the peer's. One it does collect stays its own until the
 * operator says otherwise.
 */
export async function claimSource(
  tx: Tx,
  origin: string,
  ids: readonly [string, ...string[]],
  now: string,
): Promise<Claim> {
  if (ids[0] === CROWD_SOURCE_ID) return { ok: true, generation: 0 };
  await lockChoices(tx);
  const rows = await tx<{ source_id: string; origin: string | null; generation: string }[]>`
    SELECT source_id, origin, generation::text AS generation FROM conditions.source_authority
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
  if (free.length > 0) {
    await tx`
      INSERT INTO conditions.source_authority
        (source_id, logical_id, origin, generation, chosen_at, chosen_by)
      SELECT q.id, ${ids[0]}, ${origin}, ${generation}, ${now}, 'configuration'
        FROM unnest(${free}::text[]) AS q(id)`;
  }
  return { ok: true, generation };
}

/**
 * Changes who a source is read from. Everything received of it before, from
 * any peer, is hidden by the same commit and never counts again: a page still
 * on its way was asked for under the earlier choice. The new origin shows
 * nothing until it has been read whole. This instance's own records and their
 * history stay stored whichever origin is chosen.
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
    await lockChoices(tx);
    const named = [...new Set([opts.sourceId, ...(opts.aliases ?? [])])];
    const rows = await tx<{ source_id: string; origin: string | null; generation: string }[]>`
      SELECT a.source_id, a.origin, a.generation::text AS generation
        FROM conditions.source_authority a
       WHERE a.source_id = ANY(${named}::text[])
          OR a.logical_id IN (SELECT b.logical_id FROM conditions.source_authority b
                               WHERE b.source_id = ANY(${named}::text[]))
       ORDER BY a.source_id FOR UPDATE`;
    const sources = [...new Set([...named, ...rows.map((row) => row.source_id)])];
    const last = rows.reduce((max, row) => Math.max(max, Number(row.generation)), 0);
    const settled =
      rows.length === sources.length && rows.every((row) => row.origin === opts.origin);
    if (settled) return { generation: last, sources, changed: false };
    const generation = last + 1;
    await tx`
      INSERT INTO conditions.source_authority
        (source_id, logical_id, origin, generation, chosen_at, chosen_by)
      SELECT q.id, ${opts.sourceId}, ${opts.origin}, ${generation}, ${opts.now}, ${opts.by}
        FROM unnest(${sources}::text[]) AS q(id)
      ON CONFLICT (source_id) DO UPDATE
        SET logical_id = excluded.logical_id, origin = excluded.origin,
            generation = excluded.generation, chosen_at = excluded.chosen_at,
            chosen_by = excluded.chosen_by`;
    const held = await tx<{ ref: string }[]>`
      SELECT ref::text AS ref FROM conditions.peer_grant
       WHERE source_id = ANY(${sources}::text[]) AND state <> 'closed'`;
    await closeGrants(
      tx,
      held.map((row) => Number(row.ref)),
      "displaced",
      opts.now,
    );
    return { generation, sources, changed: true };
  }) as Promise<{ generation: number; sources: string[]; changed: boolean }>;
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
