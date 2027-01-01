import { verifyInstanceId, type WorkRole } from "@openconditions/core/server";
import type { CatalogFeed } from "@openconditions/ingest-framework";
import {
  ATTEMPT_AUTHORIZED,
  ATTEMPT_PERMITTED,
  ATTEMPT_ROLE_HELD,
  lockInstanceRevision,
} from "@openconditions/storage";
import type postgres from "postgres";
import { executionDigest, scheduleKey, scheduleOf } from "../acquisition/execution.js";
import { feedAccounts } from "../credentials/requirements.js";
import { dataHosts } from "../feed-host.js";
import { boundParts, partsAllowed } from "../releases/dependencies.js";
import {
  alignEndpoints,
  type EndpointsSettled,
  NOTHING_RENEWED,
  settleEndpoints,
} from "./endpoint-account.js";
import { type RoleOwner, roleIsHeld, type WorkAuthority } from "./lease.js";
import { lockAdmission, shareApproval, shareRole } from "./lock-order.js";
import { pauseOfWork } from "./pause.js";
import { type EndpointAnswers, spentBy, transfersOf } from "./spent.js";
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
  publisher: PublisherLimits;
}

/** What the publisher of a source counts its work by. */
interface PublisherLimits {
  /** The provider accounts whose credentials the work goes by. */
  accounts: readonly string[];
  /** Its stated rate: the process paces itself by it, and one that takes over leaves the minute free. */
  perMinute?: number | undefined;
  perDay?: number | undefined;
  dailyByAccount?: Readonly<Record<string, number>> | undefined;
}

/** What a feed and its accounts declare of it. */
export const publisherLimits = (feed: CatalogFeed): WorkPermit["publisher"] => ({
  accounts: feedAccounts(feed),
  dailyByAccount: feed.dailyByAccount,
  perDay: feed.requestLimits?.perDay,
  perMinute: feed.requestLimits?.perMinute,
});

/** Why work was not admitted. */
export type Refusal =
  | {
      /** The process does not hold its role; the instance is held after restore; the feed is not approved, or not for this role; its definition or timing is not the committed one; other work of the scope runs. */
      reason: "not_owner" | "recovery" | "not_approved" | "outdated" | "busy" | "not_due";
    }
  | {
      /**
       * For `waitMs` more at the most: a request of earlier work may still be under way,
       * or whoever it would ask wants to be left alone.
       */
      reason: "outstanding" | "paused";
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
 * it, for its role and at its timing, and collected here rather than read from a
 * peer. Work of the scope that lost its authority is closed as superseded; work
 * that still has it, and any request of earlier work that may still be under way,
 * keeps this out. A request of a source that moved to another role, or is read
 * another way since, keeps out all of the source's work, not just its scope's.
 */
export function admitWorkIn(
  tx: postgres.TransactionSql,
  owner: RoleOwner,
  { feed, purpose, scope = SOURCE_SCOPE, at }: WorkRequest,
  options: { build?: string; ready?: () => Promise<boolean> } = {},
): Promise<Admission> {
  return open(tx, owner, {
    ready: options.ready,
    sourceId: feed.id,
    scope,
    purpose,
    at,
    build: options.build ?? null,
    hosts: dataHosts(feed),
    // A cell pays for each request from a quota every process shares.
    publisher: {
      ...publisherLimits(feed),
      ...(purpose === "cell" ? { perMinute: undefined } : {}),
    },
    schedule: scheduleOf(feed),
    dependencies: boundParts(feed),
    async grounds() {
      const [state] = await tx<
        {
          approved: boolean;
          current: boolean;
          removing: boolean;
          epoch: number;
          generation: number;
        }[]
      >`
        SELECT p.review IS NOT NULL AND p.blocked IS NULL
               AND (${purpose === "baseline"} OR p.delegated = (${owner.role} = 'heavy'))
               AND conditions.source_is_own(p.source_id) AS approved,
               COALESCE(p.execution = ${executionDigest(feed)}
                        AND p.schedule = ${scheduleKey(feed)}, false) AS current,
               EXISTS (SELECT 1 FROM conditions.source s
                        WHERE s.id = p.source_id AND s.pending_removal IS NOT NULL) AS removing,
               p.epoch, p.generation
          FROM conditions.source_approval p WHERE p.source_id = ${feed.id}`;
      if (!state?.approved) return { reason: "not_approved" };
      if (!state.current) return { reason: "outdated" };
      if (state.removing) return { reason: "busy" };
      // A publisher's own baseline says nothing of its endpoints.
      if (purpose !== "baseline") await alignEndpoints(tx, feed);
      return { epoch: state.epoch, generation: state.generation };
    },
  });
}

/** Admits a job of the service itself, named as a source would be, with an `@` before it. */
export function admitAuxiliaryIn(
  tx: postgres.TransactionSql,
  owner: RoleOwner,
  job: { name: `@${string}`; at: string },
  options: { build?: string } = {},
): Promise<Admission> {
  return open(tx, owner, {
    sourceId: job.name,
    scope: SOURCE_SCOPE,
    purpose: "auxiliary",
    at: job.at,
    build: options.build ?? null,
    hosts: [],
    publisher: { accounts: [] },
    schedule: null,
    grounds: async () => ({ epoch: null, generation: 0 }),
  });
}

/**
 * Admits a command an operator runs on one feed of `instanceId`, approved or
 * not: running it is the operator's own decision, and it publishes nothing. The
 * attempt opened here is all the authority it has: of this instance, source and
 * scope, and closed by whatever restricts the source, after which the command
 * sends and stores nothing more. It takes the source's whole scope, so it and the
 * service's polls never ask the publisher at once. A source whose display was
 * denied, or that is read from a peer, is not asked at all.
 */
export function admitOperatorIn(
  tx: postgres.TransactionSql,
  owner: RoleOwner,
  { feed, at, instanceId }: Pick<WorkRequest, "feed" | "at"> & { instanceId: string },
  options: { build?: string } = {},
): Promise<Admission> {
  return open(tx, owner, {
    sourceId: feed.id,
    scope: SOURCE_SCOPE,
    purpose: "operator",
    at,
    build: options.build ?? null,
    hosts: dataHosts(feed),
    publisher: publisherLimits(feed),
    schedule: null,
    async grounds() {
      // A restriction that commits from here on finds the attempt, and one before is seen.
      await tx`SELECT 1 FROM conditions.source WHERE id = ${feed.id} FOR SHARE`;
      const [state] = await tx<{ permitted: boolean }[]>`
        SELECT ${tx.unsafe(ATTEMPT_PERMITTED)} AS permitted
          FROM (SELECT ${feed.id}::text AS source, 'operator' AS purpose, ${owner.role}::text AS role,
                       NULL::int AS approval_epoch, 0 AS generation) a`;
      const own = (await verifyInstanceId(tx, instanceId)) === "match";
      return own && state?.permitted ? { epoch: null, generation: 0 } : { reason: "not_approved" };
    },
  });
}

/** What the work may be done on: what it is admitted under, or why it is not. */
type Grounds =
  { epoch: number | null; generation: number } | { reason: "not_approved" | "outdated" | "busy" };

interface OpenWork {
  sourceId: string;
  scope: string;
  purpose: WorkPurpose;
  at: string;
  schedule: ReturnType<typeof scheduleOf> | null;
  build: string | null;
  dependencies?: string[] | undefined;
  /** Recheck a scheduled poll once no earlier attempt can reserve another request. */
  ready?: (() => Promise<boolean>) | undefined;
  /** Whom it will ask, as far as that is known before. */
  hosts: readonly string[];
  publisher: PublisherLimits;
  /** Judges the work once everything it rests on is held. */
  grounds: () => Promise<Grounds>;
}

/**
 * Takes the locks of an admission (`lock-order.ts`), judges the work by what
 * stands then, clears its scope of work that has no authority left and opens the
 * attempt. It waits for an attempt that commits its effects right now, which
 * keeps its result.
 */
async function open(
  tx: postgres.TransactionSql,
  owner: RoleOwner,
  work: OpenWork,
): Promise<Admission> {
  const { sourceId, scope, purpose } = work;
  // A command may have neither a source nor an approval row to lock. Serialize
  // its admission with decisions so they always see and end its attempt.
  if (purpose === "operator") await lockInstanceRevision(tx);
  if (work.dependencies) {
    // Share the revision lock with other admissions. A withdrawal either
    // sees this attempt, or was already committed when we check its parts.
    await tx`SELECT 1 FROM conditions.instance_state FOR SHARE`;
    if (!(await partsAllowed(tx, work.dependencies)))
      return { refused: { reason: "not_approved" } };
  }
  await lockAdmission(tx, sourceId, scope);
  await shareRole(tx, owner.role);
  await shareApproval(tx, sourceId);
  await tx`
    SELECT 1 FROM conditions.source_poll_attempt
     WHERE source = ${sourceId} AND scope = ${scope} AND outcome = 'running'
     ORDER BY id FOR UPDATE`;
  if (!(await roleIsHeld(tx, owner))) return { refused: { reason: "not_owner" } };
  const grounds = await work.grounds();
  if ("reason" in grounds) return { refused: grounds };
  const [instance] = await tx<{ held: boolean }[]>`SELECT conditions.instance_is_held() AS held`;
  if (instance?.held !== false) return { refused: { reason: "recovery" } };
  const { epoch, generation } = grounds;

  const running = await tx<{ id: string; authorized: boolean }[]>`
    SELECT a.id, ${tx.unsafe(ATTEMPT_AUTHORIZED)} AS authorized
      FROM conditions.source_poll_attempt a
     WHERE a.source = ${sourceId} AND a.scope = ${scope} AND a.outcome = 'running'
     ORDER BY a.id`;
  const known = ended.get(scopeKey(work));
  const alive = running.filter((a) => a.authorized && !known?.has(Number(a.id)));
  if (alive.length > 0) return { refused: { reason: "busy" } };
  await supersede(
    tx,
    running.map((a) => Number(a.id)),
  );
  if (work.ready && !(await work.ready())) return { refused: { reason: "not_due" } };
  // What was reserved before the clock was set back counts from now on, for as long as it was.
  await tx`
    UPDATE conditions.dispatch_reservation d SET
      reserved_at = d.reserved_at - r.ahead, settled_at = d.settled_at - r.ahead,
      clear_at = d.clear_at - r.ahead
      FROM (SELECT id, GREATEST(reserved_at, settled_at) - clock_timestamp() AS ahead
              FROM conditions.dispatch_reservation WHERE source_id = ${sourceId}) r
     WHERE d.id = r.id AND r.ahead > interval '0'`;
  // Only now, with the earlier attempts closed, can no further request of theirs be reserved.
  const over = [...(settled.get(sourceId) ?? [])];
  // A request under way concerns its own scope, unless the source moved on since. The
  // pace its publisher set is one for the whole source, and kept by whoever sent it itself.
  const [outstanding] = await tx<{ wait_ms: number | null }[]>`
    SELECT extract(epoch FROM max(clear_at) - clock_timestamp())::float8 * 1000 AS wait_ms
      FROM conditions.dispatch_reservation
     WHERE source_id = ${sourceId} AND clear_at > clock_timestamp()
       AND CASE WHEN settled_at IS NULL
             THEN id <> ALL(${over}::bigint[])
              AND (scope = ${scope} OR role <> ${owner.role} OR generation <> ${generation}
                   OR (incarnation <> ${owner.incarnation} AND ${work.publisher.perMinute !== undefined}))
             ELSE role <> ${owner.role} OR incarnation <> ${owner.incarnation} END`;
  if (outstanding?.wait_ms != null) {
    return { refused: { reason: "outstanding", waitMs: Math.max(0, outstanding.wait_ms) } };
  }
  const { hosts, publisher } = work;
  const pauseMs = await pauseOfWork(tx, { hosts, accounts: publisher.accounts });
  if (pauseMs > 0) return { refused: { reason: "paused", waitMs: pauseMs } };
  await tx`
    DELETE FROM conditions.dispatch_reservation
     WHERE source_id = ${sourceId}
       AND (clear_at <= clock_timestamp()
            OR (settled_at IS NULL AND id = ANY(${over}::bigint[])))`;
  const [row] = await tx<{ id: string }[]>`
    INSERT INTO conditions.source_poll_attempt
      (source, attempted_at, outcome, network_validated, purpose, scope, role, incarnation,
       approval_epoch, generation, cadence_sec, slowest_cadence_sec, freshness_window_sec, build, release_dependencies)
    VALUES (${sourceId}, ${work.at}, 'running', false, ${purpose}, ${scope}, ${owner.role},
            ${owner.incarnation}, ${epoch}, ${generation}, ${work.schedule?.cadenceSec ?? null},
            ${work.schedule?.slowestCadenceSec ?? null},
            ${work.schedule?.freshnessWindowSec ?? null}, ${work.build}, ${work.dependencies ?? null}::text[])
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
      publisher,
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
  /** Scheduled endpoint keys whose held bodies this transaction accepts. */
  acceptedPolls?: readonly string[];
  /** What it says of the source's endpoints from now on, where the publisher gave it anything to go by. */
  endpoints?: Omit<EndpointsSettled, "answered" | "bodies">;
  outcome: string;
  networkValidated: boolean;
  published: boolean;
  activeEvents: number | null;
  inserted: number | null;
  updated: number | null;
  deleted: number | null;
  rejected: number | null;
  /**
   * Of a publication, the records of its answer that are stored now as it states them, new,
   * changed or unchanged. Those stored before and not confirmed by it are not among them.
   */
  accepted?: number;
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

/** Under whose hold of the role each piece of work that is being carried out runs. */
const carriedBy = new WeakMap<WorkPermit, Pick<WorkAuthority, "assured">>();

/** Has every check of `permit` from now on ask the process that carries it out as well. */
export function carriedUnder(permit: WorkPermit, authority: Pick<WorkAuthority, "assured">): void {
  carriedBy.set(permit, authority);
}

/**
 * Holds everything `permit` rests on until the transaction ends, in the order of
 * `lock-order.ts`, and only then asks whether it still stands: its attempt runs,
 * and the lease, the approval and the restrictions are those it was admitted
 * under. Throws {@link WorkSuperseded}, naming what ended, once one is not. The
 * lease has to stand by the process's own clock too: a lapse nobody saw looks undone
 * once the database's clock is set back, and that one never goes back.
 */
export async function holdPermit(
  tx: postgres.TransactionSql,
  permit: WorkPermit,
  mode: "share" | "update",
): Promise<void> {
  if (permit.purpose === "operator") {
    await tx`SELECT 1 FROM conditions.source WHERE id = ${permit.sourceId} FOR SHARE`;
  }
  await shareRole(tx, permit.role);
  await shareApproval(tx, permit.sourceId);
  await tx`
    SELECT 1 FROM conditions.source_poll_attempt WHERE id = ${permit.attemptId}
     ${mode === "update" ? tx`FOR UPDATE` : tx`FOR SHARE`}`;
  const [stands] = await tx<{ held: boolean; permitted: boolean; running: boolean }[]>`
    SELECT ${tx.unsafe(ATTEMPT_ROLE_HELD)} AS held, ${tx.unsafe(ATTEMPT_PERMITTED)} AS permitted,
           a.outcome = 'running' AS running
      FROM conditions.source_poll_attempt a
     WHERE a.id = ${permit.attemptId} AND a.source = ${permit.sourceId}`;
  if (stands?.held === false) {
    throw new WorkSuperseded(permit, "its owner no longer holds the role");
  }
  if (carriedBy.get(permit)?.assured === false) {
    throw new WorkSuperseded(permit, "its role is in doubt");
  }
  if (stands?.permitted === false) throw new WorkSuperseded(permit, "its approval changed");
  if (stands?.running !== true) throw new WorkSuperseded(permit, "it was closed");
}

/** The outcomes with which a poll's answers were read, and what they say was stored. */
const ACCEPTING = ["changed", "validated_unchanged", "complete_empty"];

/** The endpoints whose answers stand with the end a poll came to. */
function acceptedAnswers(
  answers: EndpointAnswers | undefined,
  { outcome, networkValidated, published, acceptedPolls = [] }: AttemptTerminal,
): string[] {
  const accepted =
    ACCEPTING.includes(outcome) ||
    // The live states failed, and the answers beside them were confirmed without them.
    (outcome === "failed" && networkValidated) ||
    (answers?.inParts === true && published);
  return [...acceptedPolls, ...(accepted ? (answers?.keys ?? []) : [])];
}

/**
 * What ends every transaction that changes something on behalf of admitted
 * work: commits it only while `permit` stands ({@link holdPermit}), and rolls all
 * of it back once it does not. With `terminal` it closes the attempt in the same
 * step, so no attempt ends twice; without, the work goes on after this commit. A
 * takeover or a denial that commits first is seen; one that comes later waits for
 * this commit alone, never for the writes before it.
 */
export async function guardEffects(
  tx: postgres.TransactionSql,
  permit: WorkPermit,
  terminal?: AttemptTerminal,
): Promise<void> {
  await holdPermit(tx, permit, terminal === undefined ? "share" : "update");
  if (terminal === undefined) return;
  const { partitions: p, payloadHashes } = terminal;
  const spent = spentBy(permit);
  const { requests, receivedBytes, walFrom } = spent;
  const work = {
    ...(spent.byRole ? transfersOf(spent) : {}),
    ...(await spent.storage?.counters()),
  };
  if (terminal.acceptedPolls?.length) {
    // Take the account locks after the permit locks. A rollback leaves the
    // reservation spent but every previous accepted revision intact.
    await tx`UPDATE conditions.provider_account SET accepted_attempt_id = ${permit.attemptId}
              WHERE key = ANY(${[...terminal.acceptedPolls]}::text[])`;
  }
  const answered = acceptedAnswers(spent.answers, terminal);
  if (answered.length > 0) {
    // Only now has the interval of these endpoints been spent. Any other is tried again soon.
    await tx`UPDATE conditions.provider_account SET failures = 0
              WHERE key = ANY(${answered}::text[]) AND failures > 0`;
  }
  const roleOf = (key: string) => key.slice(key.lastIndexOf(" ") + 1);
  const bodies = (terminal.acceptedPolls ?? []).map(roleOf);
  if (terminal.endpoints || answered.length > 0) {
    await settleEndpoints(tx, permit, {
      ...(terminal.endpoints ?? NOTHING_RENEWED),
      answered: answered.map(roleOf),
      bodies,
    });
  }
  const closed = await tx`
    UPDATE conditions.source_poll_attempt SET
      finished_at = clock_timestamp(), outcome = ${terminal.outcome},
      network_validated = ${terminal.networkValidated}, published = ${terminal.published},
      active_event_count = ${terminal.activeEvents}, inserted = ${terminal.inserted},
      updated = ${terminal.updated}, deleted = ${terminal.deleted}, rejected = ${terminal.rejected},
      duration_ms = ${terminal.durationMs}, requests = ${requests},
      received_bytes = ${receivedBytes},
      poll_work = ${Object.keys(work).length ? tx.json(work as never) : null},
      wal_bytes = pg_wal_lsn_diff(pg_current_wal_insert_lsn(), ${walFrom}::pg_lsn)::bigint,
      partitions_succeeded = ${p?.succeeded ?? null},
      partitions_failed = ${p?.failed ?? null}, partitions_total = ${p?.total ?? null},
      error = ${terminal.error}, payload_hashes = ${payloadHashes ? [...payloadHashes] : null}::text[]
     WHERE id = ${permit.attemptId} AND source = ${permit.sourceId} AND outcome = 'running'`;
  if (closed.count !== 1) throw new WorkSuperseded(permit, "it was closed");
}

/**
 * What ends a transaction the process runs for its role alone: maintenance, or
 * a fact about a feed it did not poll. Commits it only while the role is held.
 * `now` is where the lease is asked for as it stands; a transaction that reads
 * one snapshot throughout would see it as it was when that was taken.
 */
export async function guardRole(
  tx: postgres.TransactionSql,
  owner: RoleOwner,
  now: postgres.Sql | postgres.TransactionSql = tx,
): Promise<void> {
  await shareRole(tx, owner.role);
  if (!(await roleIsHeld(now, owner))) {
    throw new WorkSuperseded(
      { sourceId: owner.role, attemptId: owner.incarnation },
      "the process no longer holds the role",
    );
  }
}
