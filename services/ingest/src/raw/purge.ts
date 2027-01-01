import { access, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { coreLog, type IngestRole } from "@openconditions/core/server";
import { RAW_UNARCHIVED, RAW_UNKEPT, requestRawPurges } from "@openconditions/storage";
import type postgres from "postgres";
import { clearingRaw } from "./keeping.js";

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

/** What the acquisition cache of a source is kept in, files half written included. */
async function cacheFiles(dir: string, id: string): Promise<string[]> {
  const cache = `${id}.cache`;
  const names = await readdir(join(dir, "acquisition")).catch((err: NodeJS.ErrnoException) => {
    if (err.code === "ENOENT") return [];
    throw err;
  });
  return names
    .filter((name) => name === cache || name.startsWith(`${cache}.`))
    .map((name) => join(dir, "acquisition", name));
}

/**
 * Removes from this process's archive everything of the sources of which no raw
 * file is kept: the indexed payloads, pinned ones, delta bases and the newest
 * included, and what no index names, such as a file staged by a write cut short or
 * the acquisition cache. It waits for a write that is just beginning, and takes
 * the staged file from under one that goes on ({@link keepingRaw}). It then
 * confirms the volume clean, unless a poll that began before the request is still
 * open and could write once more; the next run looks again. A volume no process
 * mounts stays pending, and so does one that cannot be looked at: a failure is
 * logged and leaves the other sources to go on. Payloads left indexed once every
 * volume is clean lie nowhere and are marked evicted.
 */
export async function purgeForbiddenRaw(
  sql: postgres.Sql,
  opts: { dir: string; role: IngestRole; now: Date },
): Promise<PurgeResult> {
  await sql.begin((tx) => requestRawPurges(tx));
  const forbidden = await sql<{ id: string; pending: boolean; cached: boolean }[]>`
    SELECT s.id, NOT ${sql.unsafe(RAW_UNKEPT)} AS cached, EXISTS (SELECT 1 FROM conditions.raw_purge p
                          WHERE p.source_id = s.id AND p.completed_at IS NULL) AS pending
      FROM conditions.source s WHERE ${sql.unsafe(RAW_UNARCHIVED)} ORDER BY s.id`;
  const removed = new Map<string, number>();
  for (const { id, pending, cached } of forbidden) {
    if (!DIRECTORY.test(id)) continue;
    try {
      const n = await purgeSource(sql, id, pending, cached, opts);
      if (n > 0) removed.set(id, n);
    } catch (err) {
      coreLog.error(`[raw] ${id}: what this volume holds of it could not be removed:`, err);
    }
  }
  return { removed, pending: await pendingPurges(sql) };
}

/** Clears this volume of one source; returns how many indexed payloads went. */
async function purgeSource(
  sql: postgres.Sql,
  id: string,
  pending: boolean,
  cached: boolean,
  opts: { dir: string; role: IngestRole; now: Date },
): Promise<number> {
  const payloads = join(opts.dir, id);
  if (
    !pending &&
    !(await exists(payloads)) &&
    (cached || (await cacheFiles(opts.dir, id)).length === 0)
  ) {
    return 0;
  }
  return sql.begin(async (tx) => {
    await clearingRaw(tx, id);
    // A capture of one of these payloads waits here, then finds it evicted.
    const rows = await tx<{ hash: string; storage_key: string }[]>`
        SELECT hash, storage_key FROM conditions.raw_payload
         WHERE source_id = ${id} AND evicted_at IS NULL ORDER BY hash FOR UPDATE`;
    const here: string[] = [];
    for (const row of rows) {
      if (await exists(join(opts.dir, row.storage_key))) here.push(row.hash);
    }
    if (rows.length > 0 && !(await exists(opts.dir))) {
      throw new Error(`there is no ${opts.dir}, and the index names files of the source`);
    }
    await rm(payloads, { recursive: true, force: true });
    if (!cached) {
      for (const file of await cacheFiles(opts.dir, id)) await rm(file, { force: true });
    }
    await evict(tx, id, opts.now, here);
    await tx`
        UPDATE conditions.raw_purge p SET completed_at = ${opts.now}
         WHERE p.source_id = ${id} AND p.role = ${opts.role} AND p.completed_at IS NULL
           AND p.include_cache = ${!cached}
           AND NOT EXISTS (SELECT 1 FROM conditions.source_poll_attempt a
                            WHERE a.source = p.source_id AND a.outcome = 'running'
                              AND a.attempted_at <= p.requested_at)`;
    await evictUnheld(tx, id, opts.now);
    return here.length;
  }) as Promise<number>;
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

/** Whether there is such a file. One that cannot be looked at is not taken for absent. */
async function exists(file: string): Promise<boolean> {
  try {
    await access(file);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw err;
  }
}
