import { access, rm } from "node:fs/promises";
import { join } from "node:path";
import type { IngestRole } from "@openconditions/core/server";
import { RAW_FORBIDDEN, RAW_UNARCHIVED, requestRawPurges } from "@openconditions/storage";
import type postgres from "postgres";

/** A role's volume that may still hold raw files of a source. */
export interface PendingPurge {
  sourceId: string;
  role: IngestRole;
  requestedAt: Date;
}

export interface PurgeResult {
  /** Payloads removed from this volume, by source. */
  removed: Map<string, number>;
  /** What is still to be confirmed, on any volume. */
  pending: PendingPurge[];
}

/** A source id is a directory name under the archive: anything else is never joined to a path. */
const DIRECTORY = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/** The purges no volume has confirmed yet, oldest first. */
export async function pendingPurges(sql: postgres.Sql): Promise<PendingPurge[]> {
  const rows = await sql<{ source_id: string; role: IngestRole; requested_at: Date }[]>`
    SELECT source_id, role, requested_at FROM conditions.raw_purge
     WHERE completed_at IS NULL ORDER BY requested_at, source_id, role`;
  return rows.map((r) => ({ sourceId: r.source_id, role: r.role, requestedAt: r.requested_at }));
}

/**
 * Removes from this process's archive everything of the sources whose raw files
 * may be kept no longer: the indexed payloads, pinned ones, delta bases and the
 * newest included, and what no index names, such as a file staged by a write cut
 * short or the acquisition cache. It then confirms the volume clean, unless a
 * poll that began before the request is still open and could write once more; the
 * next run looks again. A volume no process mounts stays pending. Payloads left
 * indexed once every volume is clean lie nowhere and are marked evicted.
 */
export async function purgeForbiddenRaw(
  sql: postgres.Sql,
  opts: { dir: string; role: IngestRole; now: Date },
): Promise<PurgeResult> {
  await sql.begin((tx) => requestRawPurges(tx));
  const forbidden = await sql<{ id: string; pending: boolean; cached: boolean }[]>`
    SELECT s.id, NOT ${sql.unsafe(RAW_FORBIDDEN)} AS cached, EXISTS (SELECT 1 FROM conditions.raw_purge p
                          WHERE p.source_id = s.id AND p.completed_at IS NULL) AS pending
      FROM conditions.source s WHERE ${sql.unsafe(RAW_UNARCHIVED)} ORDER BY s.id`;
  const removed = new Map<string, number>();
  for (const { id, pending, cached } of forbidden) {
    if (!DIRECTORY.test(id)) continue;
    const payloads = join(opts.dir, id);
    const cache = join(opts.dir, "acquisition", `${id}.cache`);
    // What polls go on from is no archive: it goes where nothing at all may be kept.
    const cacheGoes = !cached && (await exists(cache));
    if (!pending && !(await exists(payloads)) && !cacheGoes) continue;
    const n = (await sql.begin(async (tx) => {
      // A capture of one of these payloads waits here, then finds it evicted.
      const rows = await tx<{ hash: string; storage_key: string }[]>`
        SELECT hash, storage_key FROM conditions.raw_payload
         WHERE source_id = ${id} AND evicted_at IS NULL ORDER BY hash FOR UPDATE`;
      const here: string[] = [];
      for (const row of rows) {
        if (await exists(join(opts.dir, row.storage_key))) here.push(row.hash);
      }
      await rm(payloads, { recursive: true, force: true });
      if (!cached) await rm(cache, { force: true });
      await evict(tx, id, opts.now, here);
      await tx`
        UPDATE conditions.raw_purge p SET completed_at = ${opts.now}
         WHERE p.source_id = ${id} AND p.role = ${opts.role} AND p.completed_at IS NULL
           AND NOT EXISTS (SELECT 1 FROM conditions.source_poll_attempt a
                            WHERE a.source = p.source_id AND a.outcome = 'running'
                              AND a.attempted_at <= p.requested_at)`;
      await evictUnheld(tx, id, opts.now);
      return here.length;
    })) as number;
    if (n > 0) removed.set(id, n);
  }
  return { removed, pending: await pendingPurges(sql) };
}

/**
 * Confirms every purge still open for a role whose volume was destroyed: the
 * operator's word for a volume no process can look at any more. Returns the
 * sources it settled.
 */
export async function confirmVolumeDestroyed(
  sql: postgres.Sql,
  role: IngestRole,
  now: Date,
): Promise<string[]> {
  return sql.begin(async (tx) => {
    const rows = await tx<{ source_id: string }[]>`
      UPDATE conditions.raw_purge SET completed_at = ${now}
       WHERE role = ${role} AND completed_at IS NULL RETURNING source_id`;
    const ids = rows.map((r) => r.source_id).sort();
    for (const id of ids) await evictUnheld(tx, id, now);
    return ids;
  }) as Promise<string[]>;
}

const evict = (tx: postgres.TransactionSql, id: string, now: Date, hashes: readonly string[]) =>
  tx`UPDATE conditions.raw_payload SET evicted_at = ${now}, pinned_reason = NULL
      WHERE source_id = ${id} AND hash = ANY(${[...hashes]}::text[]) AND evicted_at IS NULL`;

/** With every volume confirmed clean, a payload still indexed has no file anywhere. */
const evictUnheld = (tx: postgres.TransactionSql, id: string, now: Date) =>
  tx`UPDATE conditions.raw_payload h SET evicted_at = ${now}, pinned_reason = NULL
      WHERE h.source_id = ${id} AND h.evicted_at IS NULL
        AND EXISTS (SELECT 1 FROM conditions.raw_purge p WHERE p.source_id = h.source_id)
        AND NOT EXISTS (SELECT 1 FROM conditions.raw_purge p
                         WHERE p.source_id = h.source_id AND p.completed_at IS NULL)`;

async function exists(file: string): Promise<boolean> {
  try {
    await access(file);
    return true;
  } catch {
    return false;
  }
}
