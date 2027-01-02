import type postgres from "postgres";
import type { Sql } from "./bulk.js";

/** How far the instance's committed configuration has moved; see `conditions.instance_state`. */
export interface InstanceRevision {
  revision: number;
  /** The revision of the last change that took a use away. */
  restrictedRevision: number;
}

/** The configuration moved on since the caller read the revision its change was made against. */
export class StaleRevisionError extends Error {}

export async function readInstanceRevision(sql: Sql): Promise<InstanceRevision> {
  const [row] = await sql<{ revision: string; restricted_revision: string }[]>`
    SELECT revision, restricted_revision FROM conditions.instance_state`;
  return {
    revision: Number(row?.revision ?? 0),
    restrictedRevision: Number(row?.restricted_revision ?? 0),
  };
}

/**
 * The revision, held against any other change until the transaction ends: read
 * what a decision rests on after this and nothing moves it meanwhile.
 */
export async function lockInstanceRevision(tx: postgres.TransactionSql): Promise<InstanceRevision> {
  await tx`INSERT INTO conditions.instance_state (id, revision) VALUES (1, 0) ON CONFLICT DO NOTHING`;
  await tx`SELECT 1 FROM conditions.instance_state FOR UPDATE`;
  return readInstanceRevision(tx);
}

/** What a committed change to the configuration was. */
export interface InstanceChange {
  /** It took a use away: output assembled before it may hold what no longer goes out. */
  restricts?: boolean;
  /**
   * The revision the change was made against. Another change since refuses it
   * with {@link StaleRevisionError}, also one that restored what was there.
   */
  expected?: number;
}

/**
 * Advances the instance's revision within the transaction that changes what
 * the instance may do, and returns the new one. It serializes such changes,
 * and every process reads it back with its lease.
 */
export async function advanceInstanceRevision(
  tx: postgres.TransactionSql,
  change: InstanceChange = {},
): Promise<number> {
  const restricts = change.restricts === true;
  const [row] = await tx<{ revision: string }[]>`
    INSERT INTO conditions.instance_state AS s (id, revision, restricted_revision)
    VALUES (1, 1, ${restricts ? 1 : 0})
    ON CONFLICT (id) DO UPDATE SET
      revision = s.revision + 1,
      restricted_revision = CASE WHEN ${restricts} THEN s.revision + 1
                                 ELSE s.restricted_revision END,
      updated_at = now()
    RETURNING revision`;
  const revision = Number(row?.revision);
  if (change.expected !== undefined && revision !== change.expected + 1) {
    throw new StaleRevisionError(
      `the instance is at revision ${revision - 1}, not ${change.expected}: preview the change again`,
    );
  }
  return revision;
}
