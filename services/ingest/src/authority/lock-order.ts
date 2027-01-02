import type { WorkRole } from "@openconditions/core/server";
import type postgres from "postgres";

type Tx = postgres.TransactionSql;

/**
 * The locks that decide who may do what, in the one order everybody takes
 * them, so that no two ever wait for each other in a circle:
 *
 * 1. the instance's revision (`lockInstanceRevision`), exclusive for decisions and commands, shared for release-bound admissions;
 * 2. the admission of one scope of a source ({@link lockAdmission});
 * 3. what is published or restricted: the writer lock of each source
 *    (`openSourcePublication`), then its rows;
 * 4. the role: shared by whoever works under it ({@link shareRole}), alone by
 *    whoever takes it or gives it up ({@link moveRole}), which waits for nothing else;
 * 5. the approvals, by source: shared by work ({@link shareApproval}), alone by a decision;
 *    then the rows of `conditions.source`;
 * 6. the attempts, by id;
 * 7. what requests are counted in: reservations, accounts and quotas;
 * 8. the account of a source's endpoints, by role. The sweep takes it after 3, and nothing in between;
 * 9. who speaks for a source, by source, and then what its peers were granted (`conditions.settle_authority`).
 *
 * `docs/work-and-locks.md` has the reason for each step, who takes which, and what leaves the order.
 *
 * Nothing read before a lock was waited for counts after it. Whoever decides by
 * the lease, a permit or a time takes its locks first and asks then, in a
 * statement of its own: one that waits keeps the snapshot and the clock it began with.
 */

const ADMISSION = "openconditions-admission";
const ROLE = "openconditions-role";

/** One admission at a time for each source and scope. */
export const lockAdmission = (tx: Tx, sourceId: string, scope: string) =>
  tx`SELECT pg_advisory_xact_lock(hashtext(${ADMISSION}), hashtext(${`${sourceId} ${scope}`}))`;

/**
 * Keeps a role with whoever holds it until the transaction ends. It is a lock
 * beside the lease's row, so the heartbeat that renews the row every few seconds
 * never conflicts with work, however long that took.
 */
export const shareRole = (tx: Tx, role: WorkRole) =>
  tx`SELECT pg_advisory_xact_lock_shared(hashtext(${ROLE}), hashtext(${role}))`;

/** Waits until nothing is just being committed under the role, for the one that gives it up. */
export const moveRole = (tx: Tx, role: WorkRole) =>
  tx`SELECT pg_advisory_xact_lock(hashtext(${ROLE}), hashtext(${role}))`;

/** The same for whoever takes it, who does not wait: false while something is being committed under it. */
export const tryMoveRole = async (tx: Tx, role: WorkRole): Promise<boolean> =>
  (
    await tx<{ free: boolean }[]>`
      SELECT pg_try_advisory_xact_lock(hashtext(${ROLE}), hashtext(${role})) AS free`
  )[0]?.free === true;

/** Keeps a source's approval as it is until the transaction ends. */
export const shareApproval = (tx: Tx, sourceId: string) =>
  tx`SELECT 1 FROM conditions.source_approval WHERE source_id = ${sourceId} FOR SHARE`;
