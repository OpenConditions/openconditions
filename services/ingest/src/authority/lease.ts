import { coreLog, INGEST_ROLES, type IngestRole, type WorkRole } from "@openconditions/core/server";
import { type InstanceRevision, readInstanceRevision } from "@openconditions/storage";
import type postgres from "postgres";
import type { CredentialGap } from "../credentials/source.js";
import { knownCommit } from "./known-commit.js";
import { moveRole, tryMoveRole } from "./lock-order.js";

type Sql = postgres.Sql | postgres.TransactionSql;

/**
 * How long a role is held. A lease outlasts several missed renewals; the owner
 * stops trusting it `safetyMs` before the database would let it lapse, and a
 * successor waits `takeoverMs` past the lapse, so clocks that run at slightly
 * different rates never leave two owners.
 */
export const LEASE_TIMING = {
  durationMs: 30_000,
  renewMs: 5_000,
  safetyMs: 5_000,
  takeoverMs: 5_000,
} as const;
export type LeaseTiming = { readonly [K in keyof typeof LEASE_TIMING]: number };

/** One process's hold of a role: what every statement that needs it names. */
export interface RoleOwner {
  role: WorkRole;
  /** Advances with every takeover, so nothing of an earlier owner passes for this one's. */
  incarnation: number;
  holder: string;
}

/** The process no longer holds its role, or can no longer be sure of it. */
export class OwnershipLost extends Error {}

/** Who holds a role, by the database's clock. */
export interface RoleHolder extends RoleOwner {
  compatibility: string;
  /** Whether its lease runs: neither released nor lapsed. */
  live: boolean;
  /** How long until another process may take the role; not positive once it may. */
  freeInMs: number;
  expiresAt: Date;
  adoptedRevision: number;
  /** The importer release it runs. */
  release: string | null;
  report: RoleReport;
}

/** What keeps a process from working for a feed. */
export interface FeedProblem {
  /**
   * `version`: this version of the service reads the feed otherwise than it is
   * committed. `slot`: the installed release was built against another
   * description of its format. `importer`: what reads it does not run here.
   */
  code: "version" | "slot" | "importer";
  message: string;
}

/** What a process says of itself beside the revision it acts on. */
export interface RoleReport {
  /** The feeds it is to work for and does not, each with the reason. */
  problems?: Record<string, FeedProblem>;
  /** The feeds it would work for and has no credentials to go by for, each with the reason. */
  waiting?: Record<string, CredentialGap>;
  /** Why it works for none at all. */
  halted?: string;
}

/** What a process has taken up: the revision, the release and what is wrong with them here. */
export interface Adoption {
  revision: number;
  release: string | null;
  report: RoleReport;
}

/** The holder of every role that ever ran. */
export async function readRoleHolders(
  sql: Sql,
  timing: LeaseTiming = LEASE_TIMING,
): Promise<Map<WorkRole, RoleHolder>> {
  const rows = await sql<
    {
      role: WorkRole;
      incarnation: string;
      holder: string;
      compatibility: string;
      live: boolean;
      free_in_ms: number;
      expires_at: Date;
      adopted_revision: string;
      release: string | null;
      report: RoleReport;
    }[]
  >`
    SELECT role, incarnation, holder, compatibility, expires_at, adopted_revision, release, report,
           released_at IS NULL AND expires_at > clock_timestamp() AS live,
           CASE WHEN released_at IS NOT NULL THEN 0
                ELSE extract(epoch FROM expires_at - clock_timestamp())::float8 * 1000
                     + ${timing.takeoverMs} END AS free_in_ms
      FROM conditions.ingest_role_lease`;
  return new Map(
    rows.map((r) => [
      r.role,
      {
        role: r.role,
        incarnation: Number(r.incarnation),
        holder: r.holder,
        compatibility: r.compatibility,
        live: r.live,
        freeInMs: r.free_in_ms,
        expiresAt: r.expires_at,
        adoptedRevision: Number(r.adopted_revision),
        release: r.release,
        report: r.report,
      },
    ]),
  );
}

/** The holder of a process's role; an operator's command holds one too, and follows no revision. */
export type ProcessHolder = RoleHolder & { role: IngestRole };

/** The holders of the roles of processes that ever ran. */
export async function readProcessHolders(sql: Sql): Promise<Map<IngestRole, ProcessHolder>> {
  const holders = await readRoleHolders(sql);
  return new Map(
    INGEST_ROLES.flatMap((role) => {
      const holder = holders.get(role);
      return holder === undefined ? [] : [[role, { ...holder, role }] as const];
    }),
  );
}

/** Whether the lease table exists: a database no ingest process migrated yet has none. */
export async function rolesKnown(sql: Sql): Promise<boolean> {
  const [table] = await sql<{ found: boolean }[]>`
    SELECT to_regclass('conditions.ingest_role_lease') IS NOT NULL AS found`;
  return table?.found === true;
}

/** Whether another process may take the role `l`, by the database's clock. */
const roleIsFree = (sql: Sql, { takeoverMs }: LeaseTiming) =>
  sql`(l.released_at IS NOT NULL
       OR l.expires_at + make_interval(secs => ${takeoverMs / 1000}) < clock_timestamp())`;

/**
 * Takes the role, if it was never held, was released, or lapsed long enough
 * ago; undefined while another process may still act under it, or is just
 * committing what it did. The taking advances the incarnation, also for a process
 * that held it before.
 */
export async function claimRole(
  sql: postgres.Sql,
  claim: { role: WorkRole; holder: string; compatibility: string },
  timing: LeaseTiming = LEASE_TIMING,
): Promise<RoleOwner | undefined> {
  const { role, holder, compatibility } = claim;
  const duration = sql`make_interval(secs => ${timing.durationMs / 1000})`;
  const [held] = await sql<{ free: boolean; ahead: boolean }[]>`
    SELECT ${roleIsFree(sql, timing)} AS free,
           expires_at > clock_timestamp() + ${duration} + interval '1 second' AS ahead
      FROM conditions.ingest_role_lease l WHERE role = ${role}`;
  // No renewal reaches so far: it was made before the clock was set back. From here on it
  // lapses like any other, unless somebody renews it.
  if (held?.ahead) {
    await sql`
      UPDATE conditions.ingest_role_lease SET expires_at = clock_timestamp() + ${duration}
       WHERE role = ${role} AND expires_at > clock_timestamp() + ${duration}`;
  }
  // Whoever waits for the role asks again and again: nobody works more slowly for it.
  if (held?.free === false) return undefined;
  return knownCommit(sql, async (tx) => {
    if (!(await tryMoveRole(tx, role))) return undefined;
    const [row] = await tx<{ incarnation: string }[]>`
      INSERT INTO conditions.ingest_role_lease AS l
        (role, incarnation, holder, compatibility, acquired_at, expires_at)
      VALUES (${role}, 1, ${holder}, ${compatibility}, clock_timestamp(),
              clock_timestamp() + make_interval(secs => ${timing.durationMs / 1000}))
      ON CONFLICT (role) DO UPDATE SET
        incarnation = l.incarnation + 1, holder = excluded.holder,
        compatibility = excluded.compatibility, adopted_revision = 0, release = NULL, report = '{}',
        acquired_at = clock_timestamp(),
        expires_at = clock_timestamp() + make_interval(secs => ${timing.durationMs / 1000}),
        released_at = NULL, candidate = NULL, candidate_expires_at = NULL
      WHERE ${roleIsFree(tx, timing)}
      RETURNING incarnation`;
    return row && { role, holder, incarnation: Number(row.incarnation) };
  });
}

/**
 * Extends the lease while it still runs, and reads back how far the instance's
 * configuration has moved; undefined once it lapsed, was released or went to
 * another process, none of which a late renewal undoes. It is the lease's row it
 * may wait for, and only what the clock says after that counts.
 */
export async function renewRole(
  sql: Sql,
  owner: RoleOwner,
  { revision, release, report }: Adoption,
  timing: LeaseTiming = LEASE_TIMING,
): Promise<InstanceRevision | undefined> {
  const renewed = await sql`
    WITH held AS MATERIALIZED (
      SELECT role, expires_at FROM conditions.ingest_role_lease
       WHERE role = ${owner.role} AND incarnation = ${owner.incarnation}
         AND holder = ${owner.holder} AND released_at IS NULL FOR UPDATE)
    UPDATE conditions.ingest_role_lease l SET
      expires_at = clock_timestamp() + make_interval(secs => ${timing.durationMs / 1000}),
      adopted_revision = ${revision}, release = ${release}, report = ${sql.json(report as never)}
      FROM held WHERE l.role = held.role AND held.expires_at > clock_timestamp()`;
  return renewed.count === 1 ? readInstanceRevision(sql) : undefined;
}

/**
 * Gives the role up, so a successor need not wait for the lapse. Refused, and
 * left to lapse, while a request of this owner may still be under way.
 */
export function releaseRole(sql: postgres.Sql, owner: RoleOwner): Promise<boolean> {
  return knownCommit(sql, async (tx) => {
    // A request that is just being reserved under it is there afterwards.
    await moveRole(tx, owner.role);
    const released = await tx`
      UPDATE conditions.ingest_role_lease l SET released_at = clock_timestamp()
       WHERE role = ${owner.role} AND incarnation = ${owner.incarnation}
         AND holder = ${owner.holder} AND released_at IS NULL
         AND NOT EXISTS (
           SELECT 1 FROM conditions.dispatch_reservation d
            WHERE d.role = l.role AND d.incarnation = l.incarnation
              AND d.settled_at IS NULL AND d.clear_at > clock_timestamp())`;
    return released.count === 1;
  });
}

/** Whether the owner holds its role now: asked with the role shared, and not within an older snapshot. */
export async function roleIsHeld(sql: Sql, owner: RoleOwner): Promise<boolean> {
  const held = await sql`
    SELECT 1 FROM conditions.ingest_role_lease
     WHERE role = ${owner.role} AND incarnation = ${owner.incarnation}
       AND holder = ${owner.holder} AND released_at IS NULL AND expires_at > clock_timestamp()`;
  return held.length > 0;
}

/** What a process does under its role: identity for the database, assurance for itself. */
export interface WorkAuthority {
  readonly owner: RoleOwner;
  /** Whether the lease certainly still runs, by this process's own clock. */
  readonly assured: boolean;
  /** Aborts, with {@link OwnershipLost}, when the role is lost: nothing more may be sent or stored. */
  readonly signal: AbortSignal;
  /**
   * Where work is admitted, its requests are reserved and its end is noted: a
   * pool of its own, so none of that waits for a publication to let go of a
   * connection, nor a publication for work that waits for one.
   */
  readonly store: postgres.Sql;
}

export interface RoleLeaseOptions {
  /** See {@link WorkAuthority.store}. */
  store: postgres.Sql;
  timing?: LeaseTiming;
  /** Milliseconds of a clock that never goes back; default `performance.now`. */
  clock?: () => number;
  /** When the statement that took the role was sent, by that clock. */
  claimedAt: number;
  /**
   * How long the process may hold the role before it says it is at work
   * ({@link RoleLease.started}): one stuck in its start lets it lapse.
   */
  startWithinMs?: number;
  /** Called by every renewal that reads a revision other than the last one adopted. */
  onRevision?: (revision: InstanceRevision) => void;
  /** Called by every renewal that held: when to look for what else is asked of the role. */
  onRenewed?: (revision: InstanceRevision) => void;
}

/** What a process that only just took a role has taken up. */
const NOTHING_ADOPTED: Adoption = { revision: 0, release: null, report: {} };

/** A start takes as long as the migrations and the partitions do, and no longer than this. */
const START_WITHIN_MS = 15 * 60_000;

/**
 * Keeps one role for a running process: renews it on a timer and stops trusting
 * it in time when that fails. The local deadline counts from the start of the last
 * renewal that succeeded, by a monotonic clock, so neither a slow answer nor
 * a step of the wall clock lengthens it. It is a promise to stop, not the
 * proof others rely on: every request and every write checks the lease in the
 * database as well.
 */
export class RoleLease implements WorkAuthority {
  readonly #controller = new AbortController();
  readonly #timing: LeaseTiming;
  readonly #clock: () => number;
  readonly #startBy: number;
  #assuredUntil: number;
  #started = false;
  #adopted: Adoption = NOTHING_ADOPTED;
  #renewal: NodeJS.Timeout | undefined;
  #watchdog: NodeJS.Timeout | undefined;

  constructor(
    private readonly sql: postgres.Sql,
    readonly owner: RoleOwner,
    private readonly options: RoleLeaseOptions,
  ) {
    this.#timing = options.timing ?? LEASE_TIMING;
    this.#clock = options.clock ?? (() => performance.now());
    this.#assuredUntil = options.claimedAt + this.#timing.durationMs - this.#timing.safetyMs;
    this.#startBy = options.claimedAt + (options.startWithinMs ?? START_WITHIN_MS);
  }

  get signal(): AbortSignal {
    return this.#controller.signal;
  }

  get store(): postgres.Sql {
    return this.options.store;
  }

  get assured(): boolean {
    return !this.signal.aborted && this.#clock() < this.#assuredUntil;
  }

  /** Renews from now on, until the role is lost or given up. */
  keep(): this {
    this.#schedule();
    this.#watch();
    return this;
  }

  /** The process is at work: it holds the role as long as it renews it. */
  started(): void {
    this.#started = true;
  }

  /** What the process acts on from now on; the next renewal says so. */
  adopted(adoption: Adoption): void {
    this.#adopted = adoption;
  }

  /** One renewal. A failure is no loss yet: the next one may succeed within the deadline. */
  async renew(): Promise<void> {
    if (this.signal.aborted) return;
    if (!this.#started && this.#clock() >= this.#startBy) {
      this.lose("its start did not finish");
      return;
    }
    const sent = this.#clock();
    try {
      const revision = await renewRole(this.sql, this.owner, this.#adopted, this.#timing);
      if (this.signal.aborted) return;
      if (revision === undefined) {
        this.lose("the lease lapsed or another process took it");
        return;
      }
      this.#assuredUntil = Math.max(
        this.#assuredUntil,
        sent + this.#timing.durationMs - this.#timing.safetyMs,
      );
      if (revision.revision !== this.#adopted.revision) this.options.onRevision?.(revision);
      this.options.onRenewed?.(revision);
    } catch (err) {
      coreLog.warn(`[ingest] could not renew the ${this.owner.role} lease:`, err);
    }
    this.#watch();
  }

  /** Stops renewing and gives the role up if nothing is outstanding; says whether it is free. */
  async release(): Promise<boolean> {
    this.#stop();
    if (this.signal.aborted) return false;
    this.#controller.abort(new OwnershipLost(`the ${this.owner.role} role was given up`));
    return releaseRole(this.sql, this.owner);
  }

  lose(why: string): void {
    if (this.signal.aborted) return;
    this.#stop();
    this.#controller.abort(new OwnershipLost(`the ${this.owner.role} role is lost: ${why}`));
  }

  #schedule(): void {
    this.#renewal = setTimeout(() => {
      void this.renew().finally(() => {
        if (!this.signal.aborted && this.#renewal !== undefined) this.#schedule();
      });
    }, this.#timing.renewMs);
    this.#renewal.unref();
  }

  /** The deadline has its own timer: a renewal that never answers must not hold it back. */
  #watch(): void {
    clearTimeout(this.#watchdog);
    if (this.signal.aborted) return;
    const left = this.#assuredUntil - this.#clock();
    if (left <= 0) {
      this.lose("it could not be renewed in time");
      return;
    }
    this.#watchdog = setTimeout(() => this.#watch(), left);
    this.#watchdog.unref();
  }

  #stop(): void {
    clearTimeout(this.#renewal);
    clearTimeout(this.#watchdog);
    this.#renewal = undefined;
  }
}
