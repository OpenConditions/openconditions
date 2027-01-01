import type { WorkRole } from "@openconditions/core/server";
import type { CatalogFeed } from "@openconditions/ingest-framework";
import { ATTEMPT_AUTHORIZED } from "@openconditions/storage";
import type postgres from "postgres";
import { executionDigest, scheduleKey, scheduleOf } from "../acquisition/execution.js";
import type { RoleOwner } from "./lease.js";
import { spentBy } from "./spent.js";
import { WorkSuperseded } from "./superseded.js";

export { WorkSuperseded };

type Sql = postgres.Sql | postgres.TransactionSql;

/**
 * What work is for: a scheduled `poll`, one `cell` a read asked for, a
 * publisher's own `baseline` the primary refreshes whoever polls the source, an
 * `auxiliary` job of the service itself, of no reviewed source, or a command the
 * `operator` runs beside the service.
 */
type WorkPurpose = "poll" | "cell" | "baseline" | "auxiliary" | "operator";

/** The part of a source's work a poll takes: all of it. */
const SOURCE_SCOPE = "source";

/**
 * The authority one admitted piece of work runs under, fixed when it is
 * admitted. Every request it sends and every effect it commits is checked
 * against what the database says by then, so work that outlives its approval, its
 * assignment or its owner sends and changes nothing more.
 */
export interface WorkPermit {
  attemptId: number;
  sourceId: string;
  scope: string;
  purpose: WorkPurpose;
  role: WorkRole;
  incarnation: number;
  /** Null for auxiliary work and an operator's command, which no review covers. */
  approvalEpoch: number | null;
  generation: number;
}

/** Why work was not admitted. */
export type Refusal =
  | {
      /** The process does not hold its role; the feed is not approved, or not for this role; its definition or timing is not the committed one; other work of the scope runs. */
      reason: "not_owner" | "not_approved" | "outdated" | "busy";
    }
  | {
      /** A request of earlier work may still be under way, for `waitMs` more at the most. */
      reason: "outstanding";
      waitMs: number;
    };

export type Admission = { permit: WorkPermit } | { refused: Refusal };

/**
 * The attempts of this process that ended without their row saying so, because
 * the database was away: by source and scope. Nothing of them runs any more, and
 * only this process knows, so their rows would keep other work out for as long
 * as it holds its role.
 */
const ended = new Map<string, Set<number>>();
const scopeKey = ({ sourceId, scope }: Pick<WorkPermit, "sourceId" | "scope">) =>
  `${sourceId} ${scope}`;

/** Notes that the work of `permit` ended and its row could not be closed. */
export function rememberEnded(permit: WorkPermit): void {
  const key = scopeKey(permit);
  ended.set(key, (ended.get(key) ?? new Set()).add(permit.attemptId));
}

/** The requests of this process that ended while the database was away, by source: their reservations. */
const settled = new Map<string, Set<number>>();

/** Notes that the request of `reservation` ended, though its row still says otherwise. */
export function rememberSettled(sourceId: string, reservation: number): void {
  settled.set(sourceId, (settled.get(sourceId) ?? new Set()).add(reservation));
}

/** Lets go of what was noted of a scope's work and its source's requests, once an admission settled it. */
export function forgetEnded(permit: Pick<WorkPermit, "sourceId" | "scope">): void {
  ended.delete(scopeKey(permit));
  settled.delete(permit.sourceId);
}

/** Whether `permit` still holds, as a condition of a statement that commits by itself. */
export const permitHolds = (sql: Sql | postgres.ReservedSql, permit: WorkPermit) => sql`EXISTS (
  SELECT 1 FROM conditions.source_poll_attempt a
   WHERE a.id = ${permit.attemptId} AND a.outcome = 'running'
     AND ${sql.unsafe(ATTEMPT_AUTHORIZED)})`;

/** Throws {@link WorkSuperseded} once `permit` holds no more, for a change of the process's own memory. */
export async function assertPermit(sql: postgres.Sql, permit: WorkPermit): Promise<void> {
  const [row] = await sql<{ holds: boolean }[]>`SELECT ${permitHolds(sql, permit)} AS holds`;
  if (row?.holds !== true) throw new WorkSuperseded(permit, "nothing it read is kept");
}

export interface WorkRequest {
  feed: CatalogFeed;
  purpose: Exclude<WorkPurpose, "auxiliary" | "operator">;
  /** Default the whole source. */
  scope?: string;
  /** When the work began, as its attempt and its records say. */
  at: string;
}

/**
 * Admits one piece of work of a feed within the caller's transaction, one at a
 * time per source and scope. The feed must be approved as the caller read
 * it, for its role and at its timing. Work of the scope that lost its authority
 * is closed as superseded; work that still has it, and any request of earlier
 * work that may still be under way, keeps this out. A request of a source
 * that moved to another role, or is read another way since, keeps out all of
 * the source's work, not just its scope's.
 */
export async function admitWorkIn(
  tx: postgres.TransactionSql,
  owner: RoleOwner,
  { feed, purpose, scope = SOURCE_SCOPE, at }: WorkRequest,
  options: { build?: string } = {},
): Promise<Admission> {
  await tx`SELECT pg_advisory_xact_lock(hashtext('openconditions-admission'),
                                        hashtext(${`${feed.id} ${scope}`}))`;
  const [state] = await tx<
    {
      owned: boolean;
      approved: boolean;
      current: boolean;
      epoch: number | null;
      generation: number | null;
    }[]
  >`
    SELECT EXISTS (
             SELECT 1 FROM conditions.ingest_role_lease
              WHERE role = ${owner.role} AND incarnation = ${owner.incarnation}
                AND holder = ${owner.holder} AND released_at IS NULL
                AND expires_at > clock_timestamp()) AS owned,
           COALESCE(p.review IS NOT NULL AND p.blocked IS NULL
             AND (${purpose === "baseline"} OR p.delegated = (${owner.role} = 'heavy')), false)
             AS approved,
           COALESCE(p.execution = ${executionDigest(feed)} AND p.schedule = ${scheduleKey(feed)},
                    false) AS current,
           p.epoch, p.generation
      FROM (SELECT 1) one
      LEFT JOIN conditions.source_approval p ON p.source_id = ${feed.id}`;
  if (!state?.owned) return { refused: { reason: "not_owner" } };
  if (!state.approved || state.epoch === null || state.generation === null) {
    return { refused: { reason: "not_approved" } };
  }
  if (!state.current) return { refused: { reason: "outdated" } };
  const admitted = { epoch: state.epoch, generation: state.generation };
  const schedule = scheduleOf(feed);
  return open(tx, owner, {
    sourceId: feed.id,
    scope,
    purpose,
    at,
    epoch: admitted.epoch,
    generation: admitted.generation,
    schedule,
    build: options.build ?? null,
  });
}

/** Admits a job of the service itself, named as a source would be, with an `@` before it. */
export async function admitAuxiliaryIn(
  tx: postgres.TransactionSql,
  owner: RoleOwner,
  job: { name: `@${string}`; at: string },
  options: { build?: string } = {},
): Promise<Admission> {
  await tx`SELECT pg_advisory_xact_lock(hashtext('openconditions-admission'),
                                        hashtext(${`${job.name} ${SOURCE_SCOPE}`}))`;
  if (!(await holdsRole(tx, owner))) return { refused: { reason: "not_owner" } };
  return open(tx, owner, {
    sourceId: job.name,
    scope: SOURCE_SCOPE,
    purpose: "auxiliary",
    at: job.at,
    epoch: null,
    generation: 0,
    schedule: null,
    build: options.build ?? null,
  });
}

const holdsRole = async (tx: postgres.TransactionSql, owner: RoleOwner): Promise<boolean> =>
  (
    await tx`
      SELECT 1 FROM conditions.ingest_role_lease
       WHERE role = ${owner.role} AND incarnation = ${owner.incarnation} AND holder = ${owner.holder}
         AND released_at IS NULL AND expires_at > clock_timestamp()`
  ).length > 0;

/**
 * Admits a command an operator runs on one feed, approved or not: running it is
 * the operator's own decision, and it publishes nothing. It takes the source's
 * whole scope, so it and the service's polls never ask the publisher at once,
 * and a source whose display was denied is not asked at all.
 */
export async function admitOperatorIn(
  tx: postgres.TransactionSql,
  owner: RoleOwner,
  { feed, at }: Pick<WorkRequest, "feed" | "at">,
  options: { build?: string } = {},
): Promise<Admission> {
  await tx`SELECT pg_advisory_xact_lock(hashtext('openconditions-admission'),
                                        hashtext(${`${feed.id} ${SOURCE_SCOPE}`}))`;
  if (!(await holdsRole(tx, owner))) return { refused: { reason: "not_owner" } };
  const denied = await tx`
    SELECT 1 FROM conditions.source
     WHERE id = ${feed.id} AND effective_policy -> 'denied' ? 'display'`;
  if (denied.length > 0) return { refused: { reason: "not_approved" } };
  return open(tx, owner, {
    sourceId: feed.id,
    scope: SOURCE_SCOPE,
    purpose: "operator",
    at,
    epoch: null,
    generation: 0,
    schedule: null,
    build: options.build ?? null,
  });
}

interface OpenWork {
  sourceId: string;
  scope: string;
  purpose: WorkPurpose;
  at: string;
  epoch: number | null;
  generation: number;
  schedule: ReturnType<typeof scheduleOf> | null;
  build: string | null;
}

/** Clears the scope of work that has no authority left, then opens the attempt, under the scope's lock. */
async function open(
  tx: postgres.TransactionSql,
  owner: RoleOwner,
  work: OpenWork,
): Promise<Admission> {
  const { sourceId, scope, purpose, epoch, generation } = work;
  // Waits for an attempt committing its effects right now; it keeps its result.
  const running = await tx<{ id: string; authorized: boolean }[]>`
    SELECT a.id, ${tx.unsafe(ATTEMPT_AUTHORIZED)} AS authorized
      FROM conditions.source_poll_attempt a
     WHERE a.source = ${sourceId} AND a.scope = ${scope} AND a.outcome = 'running'
     ORDER BY a.id FOR UPDATE`;
  const known = ended.get(scopeKey(work));
  const alive = running.filter((a) => a.authorized && !known?.has(Number(a.id)));
  if (alive.length > 0) return { refused: { reason: "busy" } };
  await supersede(
    tx,
    running.map((a) => Number(a.id)),
  );
  // Only now, with the earlier attempts closed, can no further request of theirs be reserved.
  const over = [...(settled.get(sourceId) ?? [])];
  const [outstanding] = await tx<{ wait_ms: number | null }[]>`
    SELECT extract(epoch FROM max(clear_at) - clock_timestamp())::float8 * 1000 AS wait_ms
      FROM conditions.dispatch_reservation
     WHERE source_id = ${sourceId} AND clear_at > clock_timestamp()
       AND NOT (settled_at IS NULL AND id = ANY(${over}::bigint[]))
       AND (settled_at IS NULL OR role <> ${owner.role} OR incarnation <> ${owner.incarnation})
       AND (scope = ${scope} OR role <> ${owner.role} OR generation <> ${generation})`;
  if (outstanding?.wait_ms != null) {
    return { refused: { reason: "outstanding", waitMs: Math.max(0, outstanding.wait_ms) } };
  }
  await tx`
    DELETE FROM conditions.dispatch_reservation
     WHERE source_id = ${sourceId}
       AND (clear_at <= clock_timestamp()
            OR (settled_at IS NULL AND id = ANY(${over}::bigint[])))`;
  const [row] = await tx<{ id: string }[]>`
    INSERT INTO conditions.source_poll_attempt
      (source, attempted_at, outcome, network_validated, purpose, scope, role, incarnation,
       approval_epoch, generation, cadence_sec, slowest_cadence_sec, freshness_window_sec, build)
    VALUES (${sourceId}, ${work.at}, 'running', false, ${purpose}, ${scope}, ${owner.role},
            ${owner.incarnation}, ${epoch}, ${generation}, ${work.schedule?.cadenceSec ?? null},
            ${work.schedule?.slowestCadenceSec ?? null},
            ${work.schedule?.freshnessWindowSec ?? null}, ${work.build})
    RETURNING id`;
  if (row === undefined) throw new Error(`no attempt was opened for ${sourceId}`);
  return {
    permit: {
      attemptId: Number(row.id),
      sourceId,
      scope,
      purpose,
      role: owner.role,
      incarnation: owner.incarnation,
      approvalEpoch: epoch,
      generation,
    },
  };
}

/** Closes attempts that have no authority left, once: they changed nothing and count for nothing. */
async function supersede(sql: Sql, ids: readonly number[], error?: string): Promise<number> {
  if (ids.length === 0) return 0;
  const closed = await sql`
    UPDATE conditions.source_poll_attempt
       SET outcome = 'superseded', finished_at = clock_timestamp(), error = ${error ?? null}
     WHERE id = ANY(${[...ids]}::bigint[]) AND outcome = 'running'`;
  return closed.count;
}

/** Closes the attempt of work whose effects were refused; false when it was closed already. */
export async function closeSuperseded(
  sql: Sql,
  permit: WorkPermit,
  why?: string,
): Promise<boolean> {
  return (await supersede(sql, [permit.attemptId], why)) === 1;
}

/**
 * Closes every running attempt whose authority ended: what a process that
 * stopped, lost its role or saw its feed withdrawn left behind, and what this
 * one knows to have ended (`rememberEnded`). Any other attempt of a live owner
 * stays, whichever role it holds.
 */
export async function closeAbandonedAttempts(sql: postgres.Sql): Promise<number> {
  const over = new Map([...ended].map(([key, ids]) => [key, [...ids]] as const));
  const abandoned = await sql<{ id: string }[]>`
    SELECT a.id FROM conditions.source_poll_attempt a
     WHERE a.outcome = 'running'
       AND (NOT ${sql.unsafe(ATTEMPT_AUTHORIZED)}
            OR a.id = ANY(${[...over.values()].flat()}::bigint[]))`;
  const closed = await sql.begin((tx) =>
    supersede(
      tx,
      abandoned.map((a) => Number(a.id)),
      "abandoned: its process stopped or lost its authority",
    ),
  );
  for (const [key, ids] of over) {
    const noted = ended.get(key);
    for (const id of ids) noted?.delete(id);
    if (noted?.size === 0) ended.delete(key);
  }
  return closed;
}

/** How an attempt ended, as its row records it. */
export interface AttemptTerminal {
  outcome: string;
  networkValidated: boolean;
  published: boolean;
  activeEvents: number | null;
  inserted: number | null;
  updated: number | null;
  deleted: number | null;
  rejected: number | null;
  durationMs: number | null;
  partitions: { succeeded: number; failed: number; total: number } | null;
  error: string | null;
  payloadHashes: readonly string[] | null;
}

/** The end of work that published nothing and validated nothing, but for how it ended. */
export const NOTHING_PUBLISHED: Omit<AttemptTerminal, "outcome" | "error" | "durationMs"> = {
  networkValidated: false,
  published: false,
  activeEvents: null,
  inserted: null,
  updated: null,
  deleted: null,
  rejected: null,
  partitions: null,
  payloadHashes: null,
};

/**
 * The last statement of every transaction that changes something on behalf of
 * admitted work: commits it only while the exact attempt runs and its lease,
 * approval, assignment and generation are the ones it was admitted under, and
 * throws {@link WorkSuperseded}, rolling all of it back, once one is not. With
 * `terminal` it closes the attempt in the same step, so no attempt ends twice;
 * without, the work goes on after this commit.
 *
 * Lock order: the source's writer lock and its rows, then, here, the lease, the
 * approval and the attempt. A takeover or a denial that commits first is seen;
 * one that comes later waits for this commit alone, never for the writes before
 * it.
 */
export async function guardEffects(
  tx: postgres.TransactionSql,
  permit: WorkPermit,
  terminal?: AttemptTerminal,
): Promise<void> {
  const lease = await tx`
    SELECT 1 FROM conditions.ingest_role_lease
     WHERE role = ${permit.role} AND incarnation = ${permit.incarnation}
       AND released_at IS NULL AND expires_at > clock_timestamp()
       FOR SHARE`;
  if (lease.length === 0) throw new WorkSuperseded(permit, "its owner no longer holds the role");
  if (permit.approvalEpoch !== null) {
    const approval = await tx`
      SELECT 1 FROM conditions.source_approval
       WHERE source_id = ${permit.sourceId} AND review IS NOT NULL AND blocked IS NULL
         AND epoch = ${permit.approvalEpoch} AND generation = ${permit.generation}
         AND (${permit.purpose === "baseline"} OR delegated = (${permit.role} = 'heavy'))
         FOR SHARE`;
    if (approval.length === 0) throw new WorkSuperseded(permit, "its approval changed");
  }
  if (terminal === undefined) {
    const running = await tx`
      SELECT 1 FROM conditions.source_poll_attempt
       WHERE id = ${permit.attemptId} AND source = ${permit.sourceId} AND outcome = 'running'
         FOR SHARE`;
    if (running.length === 0) throw new WorkSuperseded(permit, "it was closed");
    return;
  }
  const { partitions: p, payloadHashes } = terminal;
  const { requests, receivedBytes, unmeasured, walFrom } = spentBy(permit);
  const closed = await tx`
    UPDATE conditions.source_poll_attempt SET
      finished_at = clock_timestamp(), outcome = ${terminal.outcome},
      network_validated = ${terminal.networkValidated}, published = ${terminal.published},
      active_event_count = ${terminal.activeEvents}, inserted = ${terminal.inserted},
      updated = ${terminal.updated}, deleted = ${terminal.deleted}, rejected = ${terminal.rejected},
      duration_ms = ${terminal.durationMs}, requests = ${requests},
      received_bytes = ${unmeasured ? null : receivedBytes},
      wal_bytes = pg_wal_lsn_diff(pg_current_wal_insert_lsn(), ${walFrom}::pg_lsn)::bigint,
      partitions_succeeded = ${p?.succeeded ?? null},
      partitions_failed = ${p?.failed ?? null}, partitions_total = ${p?.total ?? null},
      error = ${terminal.error}, payload_hashes = ${payloadHashes ? [...payloadHashes] : null}::text[]
     WHERE id = ${permit.attemptId} AND source = ${permit.sourceId} AND outcome = 'running'`;
  if (closed.count !== 1) throw new WorkSuperseded(permit, "it was closed");
}

/**
 * The last statement of a transaction the process runs for its role alone:
 * maintenance, or a fact about a feed it did not poll. Commits it only while the
 * role is held.
 */
export async function guardRole(tx: postgres.TransactionSql, owner: RoleOwner): Promise<void> {
  const lease = await tx`
    SELECT 1 FROM conditions.ingest_role_lease
     WHERE role = ${owner.role} AND incarnation = ${owner.incarnation} AND holder = ${owner.holder}
       AND released_at IS NULL AND expires_at > clock_timestamp()
       FOR SHARE`;
  if (lease.length === 0) {
    throw new WorkSuperseded(
      { sourceId: owner.role, attemptId: owner.incarnation },
      "the process no longer holds the role",
    );
  }
}
