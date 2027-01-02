import { RAW_SOURCES, RAW_UNARCHIVED, RAW_UNKEPT } from "@openconditions/storage";
import type postgres from "postgres";
import { permitHolds, type WorkPermit } from "../authority/permit.js";

/** A payload from before the latest request cannot be reused, even while still indexed. */
export const RETIRED_RAW = `EXISTS (
  SELECT 1 FROM conditions.raw_purge p WHERE p.source_id = h.source_id AND p.role = 'primary'
     AND NOT starts_with(h.storage_key, p.source_id || '/' || p.generation::text || '/'))`;

interface Generation {
  generation: string | null;
  cacheGeneration: string | null;
}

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
  store: (current: Generation, tx: postgres.TransactionSql) => Promise<T>,
  archive?: { permit?: WorkPermit },
): Promise<T | undefined> {
  return sql.begin(async (tx) => {
    await tx`SELECT pg_advisory_xact_lock_shared(hashtextextended(${lockOf(sourceId)}, 0))`;
    const [current] = await tx<Generation[]>`
      SELECT p.generation, p.cache_generation AS "cacheGeneration"
        FROM (VALUES (${sourceId}::text)) AS f(id)
        LEFT JOIN conditions.raw_purge p ON p.source_id = f.id AND p.role = 'primary'
       WHERE ${archive?.permit ? permitHolds(tx, archive.permit) : tx`true`}
         AND NOT EXISTS (SELECT 1 FROM ${tx.unsafe(RAW_SOURCES)} s WHERE s.id = f.id
                          AND ${tx.unsafe(archive ? RAW_UNARCHIVED : RAW_UNKEPT)})`;
    return current === undefined ? undefined : store(current, tx);
  }) as Promise<T | undefined>;
}

/** Waits until nobody begins to keep anything of the source, and lets nobody until `tx` ends. */
export async function clearingRaw(tx: postgres.TransactionSql, sourceId: string): Promise<void> {
  await tx`SELECT pg_advisory_xact_lock(hashtextextended(${lockOf(sourceId)}, 0))`;
}
