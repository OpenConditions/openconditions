import { createHash, randomBytes } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import {
  appliedSchemaVersion,
  coreLog,
  expectedSchemaVersion,
  type WorkRole,
} from "@openconditions/core/server";
import type postgres from "postgres";
import type { AcquisitionPlan } from "../acquisition/plan.js";
import {
  claimRole,
  LEASE_TIMING,
  type LeaseTiming,
  RoleLease,
  type RoleLeaseOptions,
  readRoleHolders,
} from "./lease.js";

const HANDOVER = "OPENCONDITIONS_INGEST_HANDOVER_MS";

export function handoverTimeoutMs(env = process.env): number {
  const raw = env[HANDOVER]?.trim();
  if (!raw) return 0;
  const ms = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(ms) || ms > 2_147_483_647) {
    throw new Error(`${HANDOVER} must be a non-negative integer up to 2147483647`);
  }
  return ms;
}

/** Another process holds the role and this one may not wait for it. */
export class RoleTaken extends Error {}

/** What no replacement can match: a process started without handover is replaced by stopping it. */
const NO_HANDOVER = "stop-first";

/** A process that overlaps the one it replaces cannot migrate under it. */
export async function assertHandoverSchema(sql: postgres.Sql): Promise<void> {
  const expected = expectedSchemaVersion();
  const applied = await appliedSchemaVersion(sql);
  if (applied.state !== "applied" || applied.when !== expected.when) {
    throw new Error(
      `rolling ingest requires schema ${expected.tag}; stop ingest and migrate with ${HANDOVER}=0`,
    );
  }
}

/**
 * What a replacement has to share with the process it takes over from while
 * that still runs: the schema, the authority the instance gave and the
 * catalogue. Catalogue paths are local to the image or mount.
 */
export function handoverCompatibility({
  role,
  catalog,
  authority,
}: Pick<AcquisitionPlan, "role" | "catalog" | "authority">): string {
  const shared = JSON.stringify(
    [expectedSchemaVersion(), role, authority, catalog],
    (key, value) => (key === "file" ? undefined : value),
  );
  return createHash("sha256").update(shared).digest("hex");
}

export interface TakeoverOptions {
  role: WorkRole;
  /** Where the work under the role is admitted (`WorkAuthority.store`). */
  store: postgres.Sql;
  /** {@link handoverCompatibility} of a process that may overlap the one it replaces. */
  compatibility?: string;
  /** How long such a process waits for the role. */
  timeoutMs?: number;
  timing?: LeaseTiming;
  onRevision?: RoleLeaseOptions["onRevision"];
}

/** The role, or the wait for it. */
export type Takeover =
  | { state: "active"; lease: RoleLease }
  | {
      state: "standby";
      /** Settles with the role, or with undefined when `signal` ends the wait. */
      wait: (signal: AbortSignal) => Promise<RoleLease | undefined>;
      /** Gives the place up without waiting: this process turned out not to be a replacement. */
      leave: () => Promise<void>;
    };

/**
 * Takes a role for this process. A process that may overlap the current holder
 * waits as its one standby. Any other fails while the holder runs; a
 * holder that was killed leaves a lease that nobody renews, and is waited out,
 * since a dead connection is no proof that its work ended.
 */
export async function takeRole(sql: postgres.Sql, options: TakeoverOptions): Promise<Takeover> {
  const { role, store, timeoutMs = 0, timing = LEASE_TIMING, onRevision } = options;
  const compatibility = options.compatibility ?? NO_HANDOVER;
  const holder = randomBytes(8).toString("hex");
  const claim = async () => {
    const claimedAt = performance.now();
    const owner = await claimRole(sql, { role, holder, compatibility }, timing);
    return (
      owner &&
      new RoleLease(sql, owner, {
        store,
        timing,
        claimedAt,
        ...(onRevision ? { onRevision } : {}),
      }).keep()
    );
  };
  const holderNow = async () => (await readRoleHolders(sql, timing)).get(role);

  const lease = await claim();
  if (lease) return { state: "active", lease };

  if (options.compatibility === undefined) {
    const first = await holderNow();
    for (;;) {
      const now = await holderNow();
      if (now && now.expiresAt.getTime() !== first?.expiresAt.getTime()) {
        throw new RoleTaken(
          `another ${role} ingest process runs against this database; stop it first`,
        );
      }
      const waitMs = Math.max(0, now?.freeInMs ?? 0);
      coreLog.info(
        `[ingest] the last ${role} process did not give up its role; ` +
          `waiting up to ${Math.ceil(waitMs / 1000)}s for it to lapse`,
      );
      await sleep(Math.min(waitMs + 50, timing.renewMs));
      const lapsed = await claim();
      if (lapsed) return { state: "active", lease: lapsed };
    }
  }

  const current = await holderNow();
  if (current && current.compatibility !== compatibility) {
    throw new RoleTaken(
      `the running ${role} ingest process has a different catalogue, feed selection, review, assignment or handover setting; use a stop-first deployment`,
    );
  }
  if (!(await stand(sql, role, holder, timing))) {
    throw new RoleTaken("another ingest process is already waiting for handover");
  }
  const leave = async () => {
    await stepDown(sql, role, holder);
  };
  return {
    state: "standby",
    leave,
    async wait(signal) {
      const deadline = performance.now() + timeoutMs;
      let standing = performance.now();
      try {
        while (!signal.aborted) {
          const taken = await claim();
          if (taken) return taken;
          const now = performance.now();
          if (now >= deadline) throw new Error(`ingest handover timed out after ${timeoutMs} ms`);
          if (now - standing >= timing.renewMs) {
            if (!(await stand(sql, role, holder, timing))) {
              throw new RoleTaken("another ingest process waits for handover in its place");
            }
            standing = now;
          }
          await sleep(Math.min(250, deadline - now), undefined, { signal });
        }
      } catch (error) {
        if (signal.aborted) return undefined;
        throw error;
      } finally {
        await leave().catch(() => {});
      }
      return undefined;
    },
  };
}

/** Makes this process the one that waits for the role, or keeps it so. */
async function stand(
  sql: postgres.Sql,
  role: WorkRole,
  holder: string,
  timing: LeaseTiming,
): Promise<boolean> {
  const rows = await sql`
    UPDATE conditions.ingest_role_lease SET
      candidate = ${holder},
      candidate_expires_at = clock_timestamp() + make_interval(secs => ${timing.durationMs / 1000})
     WHERE role = ${role}
       AND (candidate IS NULL OR candidate = ${holder} OR candidate_expires_at < clock_timestamp())`;
  return rows.count === 1;
}

const stepDown = (sql: postgres.Sql, role: WorkRole, holder: string) =>
  sql`UPDATE conditions.ingest_role_lease SET candidate = NULL, candidate_expires_at = NULL
       WHERE role = ${role} AND candidate = ${holder}`;
