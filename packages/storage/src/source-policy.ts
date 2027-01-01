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
      SELECT id, target FROM jsonb_to_recordset(${tx.json(withdrawals)}) AS w(id text, target text)
      ON CONFLICT (namespace, target) DO UPDATE SET generation = excluded.generation`;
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
 * Asks every process role that ever ran to remove what its volume holds of each
 * source of which no raw file is kept ({@link RAW_UNARCHIVED}) and that was ever
 * worked for here, whether or not the index names a file of it: an interrupted
 * write leaves one it does not. It withdraws the request of a source that may
 * keep them again, and opens one anew that was settled before something was
 * captured since. Which files go is each role's own finding
 * (`purgeForbiddenRaw`).
 *
 * It also deletes what the database itself holds of the documents of a source
 * that may keep none: shared downloads, the messages of a bulletin and the
 * documents within a reader's state, of which the rest stays: a publisher's
 * cancellations must not be forgotten with them. For an erasure it does that
 * once, as it takes effect: polls that build on their publisher's documents need
 * the ones that are published since.
 */
export async function requestRawPurges(tx: postgres.TransactionSql): Promise<void> {
  await tx`
    DELETE FROM conditions.raw_purge p USING conditions.source s
     WHERE s.id = p.source_id AND NOT ${tx.unsafe(RAW_UNARCHIVED)}`;
  await tx`
    UPDATE conditions.raw_purge p SET requested_at = now(), completed_at = NULL
     WHERE p.completed_at IS NOT NULL AND EXISTS (
       SELECT 1 FROM conditions.raw_payload h
        WHERE h.source_id = p.source_id AND h.evicted_at IS NULL AND h.last_seen_at > p.completed_at)`;
  // An archive-only purge leaves the polling cache intact. An erasure or a
  // retention denial must reopen that request even on a stopped volume.
  const requested = await tx<{ source_id: string; include_cache: boolean }[]>`
    INSERT INTO conditions.raw_purge AS p (source_id, role, include_cache)
    SELECT s.id, r.role, ${tx.unsafe(RAW_UNKEPT)} FROM conditions.source s
     CROSS JOIN (SELECT 'primary' AS role UNION SELECT role FROM conditions.ingest_role_lease
                  WHERE role <> 'operator') r
     WHERE ${tx.unsafe(RAW_UNARCHIVED)}
       AND (EXISTS (SELECT 1 FROM conditions.raw_payload h WHERE h.source_id = s.id)
         OR EXISTS (SELECT 1 FROM conditions.source_status t WHERE t.source = s.id)
         OR EXISTS (SELECT 1 FROM conditions.source_poll_attempt a WHERE a.source = s.id)
         OR EXISTS (SELECT 1 FROM conditions.source_approval a WHERE a.source_id = s.id))
     ORDER BY s.id, r.role
    ON CONFLICT (source_id, role) DO UPDATE
       SET include_cache = excluded.include_cache, requested_at = now(), completed_at = NULL
     WHERE p.include_cache <> excluded.include_cache
    RETURNING source_id, include_cache`;
  const cleared = new Set(requested.filter((r) => r.include_cache).map((r) => r.source_id));
  const undocumented = tx`(${tx.unsafe(RAW_FORBIDDEN)}
    OR s.id = ANY(${[...cleared]}::text[]))`;
  await tx`
    DELETE FROM conditions.jma_download d USING conditions.source s
     WHERE s.id = d.source_id AND ${undocumented}`;
  await tx`
    DELETE FROM conditions.bulletin_message m USING conditions.source s
     WHERE s.id = m.source_id AND ${undocumented}`;
  // Replaced on the text, so that not a byte beside the documents changes. A state a
  // publication is replacing just now is left to the next run: none waits for the other.
  await tx`
    WITH holding AS (
      SELECT c.source_id, c.scope, '"' || c.documents || '":"(?:[^"\\\\]|\\\\.)+"' AS held
        FROM conditions.importer_checkpoint c JOIN conditions.source s ON s.id = c.source_id
       WHERE c.documents IS NOT NULL AND ${undocumented}
         FOR UPDATE OF c SKIP LOCKED)
    UPDATE conditions.importer_checkpoint c SET
      data = convert_to(regexp_replace(convert_from(c.data, 'UTF8'), h.held,
                                       '"' || c.documents || '":""', 'g'), 'UTF8'),
      revision = c.revision + 1
     FROM holding h
    WHERE c.source_id = h.source_id AND c.scope = h.scope
      AND convert_from(c.data, 'UTF8') ~ h.held`;
}
