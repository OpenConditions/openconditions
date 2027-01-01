import { type SourceExit, withheldExits, withheldFrom } from "@openconditions/core";
import { OPERATOR_ERASURE } from "@openconditions/core/server";
import type { PolicyTransition, StandingPolicy } from "@openconditions/ingest-framework";
import type postgres from "postgres";
import { endManualWork } from "./attempt-authority.js";
import type { Sql } from "./bulk.js";

/** A source's policy in force and when what it allows last changed. */
export interface SourceStanding {
  policy: StandingPolicy;
  /** The exits that policy closes to the source's data: what every SQL read goes by. */
  withheld: readonly SourceExit[];
  since: Date;
}

/** The policy in force of every stored source, retired ones included; of `ids` alone when given. */
export async function readSourceStandings(
  sql: Sql,
  ids?: readonly string[],
): Promise<Map<string, SourceStanding>> {
  const rows = await sql<
    {
      id: string;
      effective_policy: Omit<StandingPolicy, "reason">;
      effective_reason: StandingPolicy["reason"];
      effective_since: Date;
      withheld: SourceExit[];
    }[]
  >`SELECT id, effective_policy, effective_reason, effective_since, withheld
      FROM conditions.source
     ${ids === undefined ? sql`` : sql`WHERE id = ANY(${[...ids]}::text[])`}`;
  return new Map(
    rows.map((r) => [
      r.id,
      {
        policy: { ...r.effective_policy, reason: r.effective_reason },
        withheld: r.withheld,
        since: r.effective_since,
      },
    ]),
  );
}

/** Which of `ids` this instance still holds material of: records, readings or raw files. */
export async function sourcesWithMaterial(sql: Sql, ids: readonly string[]): Promise<Set<string>> {
  if (ids.length === 0) return new Set();
  const rows = await sql<{ id: string }[]>`
    SELECT s.id FROM unnest(${[...ids]}::text[]) AS s(id)
     WHERE EXISTS (SELECT 1 FROM conditions.feature r WHERE r.source_id = s.id)
        OR EXISTS (SELECT 1 FROM conditions.situation r WHERE r.source_id = s.id)
        OR EXISTS (SELECT 1 FROM conditions.offer r WHERE r.source_id = s.id)
        OR EXISTS (SELECT 1 FROM conditions.observation_latest r WHERE r.source_id = s.id)
        OR EXISTS (SELECT 1 FROM conditions.jma_download r WHERE r.source_id = s.id)
        OR EXISTS (SELECT 1 FROM conditions.bulletin_message r WHERE r.source_id = s.id)
        OR EXISTS (SELECT 1 FROM conditions.raw_payload r
                    WHERE r.source_id = s.id AND r.evicted_at IS NULL)`;
  return new Set(rows.map((r) => r.id));
}

/** The stored sources below `ids`: children of theirs, however deep, and themselves. */
export async function sourceDescendants(sql: Sql, ids: readonly string[]): Promise<string[]> {
  const rows = await sql<{ id: string }[]>`
    WITH RECURSIVE below AS (
      SELECT id FROM conditions.source WHERE id = ANY(${[...ids]}::text[])
      UNION SELECT s.id FROM conditions.source s JOIN below b ON s.parent_source_id = b.id)
    SELECT id FROM below ORDER BY id`;
  return rows.map((r) => r.id);
}

/**
 * Puts the policies `transitions` came to in force, in the caller's
 * transaction: every read that commits after it sees them. A source that takes
 * a use away also withdraws the archive a peer fetches, which may hold its
 * records; the queued changes of a source now withheld from copies stay in the
 * outbox, where every reader leaves them out. Takes no source's writer lock, so a
 * restriction never waits for a publication.
 */
export async function applySourcePolicies(
  tx: postgres.TransactionSql,
  transitions: ReadonlyMap<string, PolicyTransition>,
): Promise<void> {
  if (transitions.size === 0) return;
  const rows = [...transitions]
    .map(([id, { policy, changed }]) => {
      const { reason, ...stored } = policy;
      const copies = !withheldExits(policy).includes("copy");
      return { id, policy: stored, reason, changed, copies };
    })
    .sort((a, b) => (a.id < b.id ? -1 : 1));
  const before = await tx<{ id: string; withheld: SourceExit[]; denied: string[] }[]>`
    SELECT id, withheld, COALESCE(effective_policy -> 'denied', '[]') AS denied
      FROM conditions.source
     WHERE id = ANY(${rows.map((r) => r.id)}::text[]) ORDER BY id FOR UPDATE`;
  await tx`
    UPDATE conditions.source s SET
      policy_generation = s.policy_generation + (s.effective_policy IS DISTINCT FROM c.policy)::int,
      effective_policy = c.policy, effective_reason = c.reason,
      effective_since = CASE WHEN c.changed THEN now() ELSE s.effective_since END,
      copy_withheld_since = CASE WHEN c.copies THEN NULL
                                 WHEN ${tx.unsafe(withheldFrom("s", "copy"))} THEN s.copy_withheld_since
                                 ELSE now() END,
      updated_at = now()
     FROM jsonb_to_recordset(${tx.json(rows as never)})
       AS c(id text, policy jsonb, reason text, changed boolean, copies boolean)
    WHERE s.id = c.id`;
  const withdrawals = before.flatMap(({ id, withheld }) => {
    const step = transitions.get(id);
    if (!step?.tightened || withheld.includes("copy")) return [];
    const after = withheldExits(step.policy);
    if (after.includes("copy")) return [{ id, target: "source" }];
    return after.includes("share_derived") && !withheld.includes("share_derived")
      ? [{ id, target: "derived" }]
      : [];
  });
  if (withdrawals.length > 0) {
    await tx`
      INSERT INTO conditions.archive_withdrawal (namespace, target)
      SELECT id, target FROM jsonb_to_recordset(${tx.json(withdrawals)}) AS w(id text, target text)`;
  }
  if (
    before.some(({ id, withheld }) => !withheld.includes("copy") && transitions.get(id)?.tightened)
  ) {
    await tx`DELETE FROM conditions.archive_file`;
  }
  // What an operator runs on a source has no approval that could end with the use.
  const restricted = before.filter(({ id, denied }) => {
    const step = transitions.get(id);
    return step?.tightened || step?.policy.denied.some((use) => !denied.includes(use));
  });
  if (restricted.length > 0) {
    await endManualWork(
      tx,
      restricted.map(({ id }) => id),
    );
  }
  await requestRawPurges(tx);
}

/**
 * A restored volume or an earlier poll may name a source that is absent
 * from today's catalogue. Keep its namespace in scope through cleanup.
 */
export const RAW_SOURCES = `(
  SELECT id, withheld, raw_retention FROM conditions.source
  UNION ALL
  SELECT n.id, '{}'::text[], NULL FROM (
    SELECT namespace AS id FROM conditions.federation_tombstone e WHERE ${OPERATOR_ERASURE("e")}
    UNION SELECT source_id FROM conditions.raw_purge WHERE role = 'primary'
  ) n WHERE NOT EXISTS (SELECT 1 FROM conditions.source s WHERE s.id = n.id))`;

/** A source of whose documents nothing may be kept, by its policy or by its definition. */
export const RAW_FORBIDDEN = `(${withheldFrom("s", "keep")} OR s.raw_retention IS NOT DISTINCT FROM 'none')`;

/**
 * A source of which no raw file is kept: one that may have none, and one of
 * which a record is erased while that stands. Its publisher's files hold what the
 * record said, and go on doing so as long as it is published.
 */
export const RAW_UNKEPT = `(${RAW_FORBIDDEN} OR EXISTS (
  SELECT 1 FROM conditions.federation_tombstone e WHERE ${OPERATOR_ERASURE("e")} AND e.namespace = s.id))`;

/** With archives off, only the working cache can remain, and only while permitted. */
export const RAW_UNARCHIVED = `(${RAW_UNKEPT} OR s.raw_retention IS NOT DISTINCT FROM 'unarchived')`;

/**
 * Record the cutoff in the decision transaction. The primary row names the
 * generation that may be written next, even on a different volume. A lift
 * only ends the restriction. The old files still have to go, and a later
 * restriction gets a different generation even if no worker ran in between.
 * An erasure also clears working documents once. Pollers may need newer ones.
 */
export async function requestRawPurges(
  tx: postgres.TransactionSql,
  erased: readonly string[] = [],
): Promise<void> {
  // Decisions and both roles can discover a new restriction concurrently.
  // Never serialize the filesystem work or a poll on this lock.
  await tx`SELECT pg_advisory_xact_lock(hashtext('conditions.raw_purge'))`;
  await tx`
    UPDATE conditions.raw_purge p SET active = false FROM ${tx.unsafe(RAW_SOURCES)} s
     WHERE p.active AND s.id = p.source_id AND NOT ${tx.unsafe(RAW_UNARCHIVED)}`;
  // Attempt ids come from one sequence. The admission lock on the source's
  // approval orders its old attempts before this cutoff, independent of poll clocks.
  const requested = await tx<{ source_id: string; include_cache: boolean }[]>`
    INSERT INTO conditions.raw_purge AS p
      (source_id, role, include_cache, cache_generation, through_attempt)
    SELECT s.id, 'primary', ${tx.unsafe(RAW_UNKEPT)},
           CASE WHEN ${tx.unsafe(RAW_UNKEPT)} THEN gen_random_uuid() END,
           coalesce((SELECT max(id) FROM conditions.source_poll_attempt), 0)
      FROM ${tx.unsafe(RAW_SOURCES)} s
     WHERE ${tx.unsafe(RAW_UNARCHIVED)}
       AND ((s.id = ANY(${[...erased]}::text[]) AND EXISTS (SELECT 1 FROM conditions.source WHERE id = s.id))
         OR EXISTS (SELECT 1 FROM conditions.raw_payload h WHERE h.source_id = s.id)
         OR EXISTS (SELECT 1 FROM conditions.source_status t WHERE t.source = s.id)
         OR EXISTS (SELECT 1 FROM conditions.source_poll_attempt a WHERE a.source = s.id)
         OR EXISTS (SELECT 1 FROM conditions.importer_checkpoint c WHERE c.source_id = s.id)
         OR EXISTS (SELECT 1 FROM conditions.bulletin_message b WHERE b.source_id = s.id)
         OR EXISTS (SELECT 1 FROM conditions.jma_download d WHERE d.source_id = s.id)
         OR EXISTS (SELECT 1 FROM conditions.source_approval a WHERE a.source_id = s.id))
     ORDER BY s.id
    ON CONFLICT (source_id, role) DO UPDATE
       SET generation = excluded.generation, active = true,
           cache_generation = coalesce(excluded.cache_generation, p.cache_generation),
           through_attempt = excluded.through_attempt,
           include_cache = excluded.include_cache, requested_at = clock_timestamp(), completed_at = NULL
     WHERE NOT p.active OR p.include_cache <> excluded.include_cache
        OR p.source_id = ANY(${[...erased]}::text[])
    RETURNING source_id, include_cache`;
  await tx`
    INSERT INTO conditions.raw_purge AS h
      (source_id, role, requested_at, generation, cache_generation, through_attempt, include_cache)
    SELECT source_id, 'heavy', requested_at, generation, cache_generation, through_attempt, include_cache
      FROM conditions.raw_purge
     WHERE role = 'primary' AND active
       AND EXISTS (SELECT 1 FROM conditions.ingest_role_lease WHERE role = 'heavy')
     ORDER BY source_id
    ON CONFLICT (source_id, role) DO UPDATE
       SET requested_at = excluded.requested_at, generation = excluded.generation,
           cache_generation = excluded.cache_generation, through_attempt = excluded.through_attempt,
           include_cache = excluded.include_cache, completed_at = NULL, active = true
     WHERE h.generation <> excluded.generation`;
  const cleared = requested.filter((r) => r.include_cache).map((r) => r.source_id);
  const undocumented = tx`(${tx.unsafe(RAW_FORBIDDEN)} OR s.id = ANY(${cleared}::text[]))`;
  await tx`
    DELETE FROM conditions.jma_download d USING ${tx.unsafe(RAW_SOURCES)} s
     WHERE s.id = d.source_id AND ${undocumented}`;
  await tx`
    DELETE FROM conditions.bulletin_message m USING ${tx.unsafe(RAW_SOURCES)} s
     WHERE s.id = m.source_id AND ${undocumented}`;
  // Record the visible revision before trying its lock. Neither a skipped
  // lock nor a lift acknowledges removal. Never scrub a later replacement.
  const documents = tx`'"' || c.documents || '":"(?:[^"\\\\]|\\\\.)+"'`;
  await tx`
    INSERT INTO conditions.checkpoint_purge AS p (source_id, scope, revision)
    SELECT c.source_id, c.scope, c.revision
      FROM conditions.importer_checkpoint c JOIN ${tx.unsafe(RAW_SOURCES)} s ON s.id = c.source_id
     WHERE c.documents IS NOT NULL AND ${undocumented}
    ON CONFLICT (source_id, scope) DO UPDATE SET revision = excluded.revision
     WHERE p.revision <> excluded.revision`;
  await tx`
    WITH holding AS (
      SELECT c.source_id, c.scope, ${documents} AS held
        FROM conditions.importer_checkpoint c JOIN conditions.checkpoint_purge p
          USING (source_id, scope, revision)
       WHERE c.documents IS NOT NULL
         FOR UPDATE OF c SKIP LOCKED)
    UPDATE conditions.importer_checkpoint c SET
      data = convert_to(regexp_replace(convert_from(c.data, 'UTF8'), h.held,
                                       '"' || c.documents || '":""', 'g'), 'UTF8'),
      revision = c.revision + 1
     FROM holding h
    WHERE c.source_id = h.source_id AND c.scope = h.scope
      AND convert_from(c.data, 'UTF8') ~ h.held`;
  await tx`
    DELETE FROM conditions.checkpoint_purge p
     WHERE NOT EXISTS (SELECT 1 FROM conditions.importer_checkpoint c
                        WHERE c.source_id = p.source_id AND c.scope = p.scope AND c.revision = p.revision
                          AND c.documents IS NOT NULL AND convert_from(c.data, 'UTF8') ~ (${documents}))`;
}
