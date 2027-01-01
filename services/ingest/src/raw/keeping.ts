import { RAW_UNKEPT } from "@openconditions/storage";
import type postgres from "postgres";

const lockOf = (sourceId: string) => `raw:${sourceId}`;

/**
 * Begins to put something a source's publisher sent on this process's volume,
 * unless that may be kept no longer (`RAW_UNKEPT`): undefined then, and `store`
 * did not run. `store` leaves what it writes where the purge looks for it
 * before it returns, so a purge that waited for it ({@link clearingRaw}) finds
 * it, finished or not, and one that came first is known here.
 */
export function keepingRaw<T>(
  sql: postgres.Sql,
  sourceId: string,
  store: () => Promise<T>,
): Promise<T | undefined> {
  return sql.begin(async (tx) => {
    await tx`SELECT pg_advisory_xact_lock_shared(hashtextextended(${lockOf(sourceId)}, 0))`;
    const [unkept] = await tx`
      SELECT 1 FROM conditions.source s WHERE s.id = ${sourceId} AND ${tx.unsafe(RAW_UNKEPT)}`;
    return unkept === undefined ? store() : undefined;
  }) as Promise<T | undefined>;
}

/** Waits until nobody begins to keep anything of the source, and lets nobody until `tx` ends. */
export async function clearingRaw(tx: postgres.TransactionSql, sourceId: string): Promise<void> {
  await tx`SELECT pg_advisory_xact_lock(hashtextextended(${lockOf(sourceId)}, 0))`;
}
