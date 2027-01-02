import { access, lstat, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { coreLog, type IngestRole } from "@openconditions/core/server";
import { RAW_SOURCES, RAW_UNARCHIVED, RAW_UNKEPT, requestRawPurges } from "@openconditions/storage";
import type postgres from "postgres";
import { clearingRaw, RETIRED_RAW } from "./keeping.js";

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
async function cacheFiles(dir: string, id: string, keep: string | null): Promise<string[]> {
  const cache = `${id}.cache`;
  const current = keep && `${cache}.${keep}`;
  const names = await readdir(join(dir, "acquisition")).catch((err: NodeJS.ErrnoException) => {
    if (err.code === "ENOENT") return [];
    throw err;
  });
  return names
    .filter((name) => name === cache || name.startsWith(`${cache}.`))
    .filter((name) => !current || (name !== current && !name.startsWith(`${current}.`)))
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
 * logged and leaves the other sources to go on. Newly permitted captures
 * live in a separate directory and keep their index entries.
 */
export async function purgeForbiddenRaw(
  sql: postgres.Sql,
  opts: { dir: string; role: IngestRole; now: Date },
): Promise<PurgeResult> {
  await sql.begin((tx) => requestRawPurges(tx));
  const sources = await sql<{ id: string; pending: boolean; cache: boolean }[]>`
    SELECT s.id, p.source_id IS NOT NULL AS pending, ${sql.unsafe(RAW_UNKEPT)} AS cache
      FROM ${sql.unsafe(RAW_SOURCES)} s
      LEFT JOIN conditions.raw_purge p ON p.source_id = s.id
        AND p.role = ${opts.role} AND p.completed_at IS NULL
     WHERE p.source_id IS NOT NULL OR ${sql.unsafe(RAW_UNARCHIVED)} ORDER BY s.id`;
  const removed = new Map<string, number>();
  for (const { id, pending, cache } of sources) {
    if (!DIRECTORY.test(id)) continue;
    try {
      if (
        !pending &&
        !(await exists(join(opts.dir, id))) &&
        (!cache || (await cacheFiles(opts.dir, id, null)).length === 0)
      )
        continue;
      const n = await purgeSource(sql, id, opts);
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
  opts: { dir: string; role: IngestRole; now: Date },
): Promise<number> {
  const payloads = join(opts.dir, id);
  return sql.begin(async (tx) => {
    await clearingRaw(tx, id);
    // Re-read under the writer lock. After a lift the new directory may
    // already contain an identical hash, even for the same day and poll time.
    const [cut] = await tx<
      {
        generation: string | null;
        cache_generation: string | null;
        pending: boolean;
        archive: boolean;
        cache: boolean;
      }[]
    >`
      SELECT p.generation, p.cache_generation, p.source_id IS NOT NULL AND p.completed_at IS NULL AS pending,
             ${tx.unsafe(RAW_UNARCHIVED)} AS archive, ${tx.unsafe(RAW_UNKEPT)} AS cache
        FROM ${tx.unsafe(RAW_SOURCES)} s LEFT JOIN conditions.raw_purge p
          ON p.source_id = s.id AND p.role = ${opts.role}
       WHERE s.id = ${id}`;
    if (!cut || (!cut.pending && !cut.archive)) return 0;
    if (cut.pending && !(await exists(opts.dir)))
      throw new Error(`there is no volume at ${opts.dir}`);
    const rows = await tx<{ hash: string; storage_key: string }[]>`
        SELECT hash, storage_key FROM conditions.raw_payload h
         WHERE source_id = ${id} AND evicted_at IS NULL AND ${tx.unsafe(RETIRED_RAW)}
         ORDER BY hash FOR UPDATE`;
    const here: string[] = [];
    for (const row of rows) {
      if (await exists(join(opts.dir, row.storage_key))) here.push(row.hash);
    }
    if (cut.archive) {
      await rm(payloads, { recursive: true, force: true });
    } else if (await exists(payloads)) {
      if (!(await lstat(payloads)).isDirectory())
        throw new Error(`expected a directory at ${payloads}`);
      for (const name of await readdir(payloads)) {
        if (name !== cut.generation)
          await rm(join(payloads, name), { recursive: true, force: true });
      }
    }
    if (cut.cache || cut.cache_generation) {
      const files = await cacheFiles(opts.dir, id, cut.cache ? null : cut.cache_generation);
      for (const file of files) await rm(file, { force: true });
    }
    await evict(tx, id, opts.now, here);
    await tx`
        UPDATE conditions.raw_purge p SET completed_at = ${opts.now}
         WHERE p.source_id = ${id} AND p.role = ${opts.role} AND p.completed_at IS NULL
           AND p.generation = ${cut.generation}
           AND NOT EXISTS (SELECT 1 FROM conditions.source_poll_attempt a
                            WHERE a.source = p.source_id AND a.outcome = 'running'
                              AND a.id <= p.through_attempt)`;
    await evictUnheld(tx, id, opts.now);
    return here.length;
  }) as Promise<number>;
}

/**
 * Confirms every purge still open for a role whose volume was destroyed: the
 * operator's word for a volume no process can look at any more, that of an
 * installation the setup was restored from included. Returns the sources it settled.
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
    if (role === "heavy") {
      await tx`UPDATE conditions.instance_recovery SET report = report - 'heavyVolume'`;
    }
    const ids = rows.map((r) => r.source_id).sort();
    for (const id of ids) await evictUnheld(tx, id, now);
    return ids;
  }) as Promise<string[]>;
}

const evict = (tx: postgres.TransactionSql, id: string, now: Date, hashes: readonly string[]) =>
  tx`UPDATE conditions.raw_payload SET evicted_at = ${now}, pinned_reason = NULL
      WHERE source_id = ${id} AND hash = ANY(${[...hashes]}::text[]) AND evicted_at IS NULL`;

/** After every volume confirms, retire only index entries from before the cutoff. */
const evictUnheld = (tx: postgres.TransactionSql, id: string, now: Date) =>
  tx`UPDATE conditions.raw_payload h SET evicted_at = ${now}, pinned_reason = NULL
      WHERE h.source_id = ${id} AND h.evicted_at IS NULL
        AND ${tx.unsafe(RETIRED_RAW)}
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
