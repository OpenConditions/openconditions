import { type SourceExit, withheldExits, withheldFrom } from "@openconditions/core";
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
  withdrawnExtras: readonly string[] = [],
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
  // Earlier builds must lose these fields even if sharing resumes before cleanup.
  for (const id of withdrawnExtras) withdrawals.push({ id, target: "extras" });
  if (withdrawals.length > 0) {
    await tx`
      INSERT INTO conditions.archive_withdrawal (namespace, target)
      SELECT id, target FROM jsonb_to_recordset(${tx.json(withdrawals)}) AS w(id text, target text)`;
  }
  if (
    withdrawnExtras.length > 0 ||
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

/** Retention policy shared with the volume worker and operator erasure. */
export const RAW_FORBIDDEN = "conditions.raw_forbidden(s.withheld, s.raw_retention)";
export const RAW_SOURCES = "conditions.raw_sources()";
export const RAW_UNKEPT = "s.unkept";
export const RAW_UNARCHIVED = "s.unarchived";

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
  await tx`SELECT conditions.request_raw_purges(${[...erased]}::text[])`;
}
