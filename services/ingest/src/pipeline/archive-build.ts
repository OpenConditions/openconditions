import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { link, mkdir, readdir, rename, rm, stat } from "node:fs/promises";
import path from "node:path";
import { type QueryRunner, withPolledValidity } from "@openconditions/core";
import { coreLog, scanLatestObservations, scanRecords } from "@openconditions/core/server";
import type { RecordClass, Registry } from "@openconditions/model";
import { productionRegistry } from "@openconditions/model-registry";
import {
  type ArchivableRecord,
  type ArchiveRowKey,
  pruneRecordArchive,
  writeRecordArchive,
} from "@openconditions/publishers";
import { fileWriter } from "hyparquet-writer";
import type postgres from "postgres";

type Sql = postgres.Sql;

/** Where archive files land when no dir is configured. Deliberately a local
 * path — object storage / S3 upload is operator infra, not wired here. */
const DEFAULT_ARCHIVE_DIR = "./data/archive";

/** The archive's classes, one file each: each class has its own columns. */
export const ARCHIVE_CLASSES: readonly RecordClass[] = [
  "situation",
  "feature",
  "offer",
  "observation",
];

/** The dated file of a class's archive. */
export const archiveFileName = (cls: RecordClass, day: string) => `archive-${cls}-${day}.parquet`;

/** The stable name of a class's latest archive, which a peer fetches. */
export const latestArchiveFileName = (cls: RecordClass) => `archive-${cls}.parquet`;

export interface ArchiveBuildDeps {
  /** Injectable clock; defaults to the real wall clock (runtime, not pure). */
  now?: () => Date;
  /** Output-dir override; else env `OPENCONDITIONS_ARCHIVE_DIR`, else the default. */
  outputDir?: string;
  /** Nights of dated files to keep; else env `OPENCONDITIONS_ARCHIVE_KEEP_NIGHTS`, else 30. */
  keepNights?: number;
  /** The registry that says which readings hold while their source polls; else the production one. */
  registry?: Registry;
}

export type ArchiveBuildResult = Record<RecordClass, { path: string; bytes: number }>;

function resolveOutputDir(override?: string): string {
  // `||`, not `??`: Compose injects an empty string for an unset `${VAR:-}`,
  // which must fall through to the default rather than become the output dir.
  return override || process.env.OPENCONDITIONS_ARCHIVE_DIR || DEFAULT_ARCHIVE_DIR;
}

function pagesOf(
  tx: postgres.TransactionSql,
  cls: RecordClass,
  registry: Registry,
): AsyncIterable<readonly ArchivableRecord[]> {
  const pages = cls === "observation" ? polledPages(tx, registry) : scanRecords(tx, cls);
  return pages as AsyncIterable<readonly ArchivableRecord[]>;
}

/** The latest readings, each with the validity its source's polling gives it. */
async function* polledPages(
  tx: postgres.TransactionSql,
  registry: Registry,
): AsyncGenerator<Record<string, unknown>[]> {
  const db: QueryRunner = {
    execute: async <T>(query: string, params?: unknown[]) =>
      (await tx.unsafe(query, params as never)) as T,
  };
  for await (const page of scanLatestObservations(tx)) {
    yield await withPolledValidity(db, registry, page);
  }
}

const DATED_ARCHIVE = /^archive-(situation|feature|offer|observation)-\d{4}-\d{2}-\d{2}\.parquet$/;

/**
 * Removes erased records from the dated archive files kept in `dir`, which
 * may predate an erasure by up to the kept nights: a record tombstoned
 * `rights_revoked` (by id) and a canonical id whose erasure fact is in force
 * (by canonical id, as the inbox refuses it) are dropped from each file that
 * holds them, which is rewritten in place — and the class's stable name moved
 * with it when it points there. A file dated after an erasure's day was built
 * without it and is not read for it. Best-effort per file: a file that cannot
 * be rewritten is logged and tried again the next night.
 */
export async function pruneErasedArchives(sql: Sql, dir: string, now: string): Promise<number> {
  // Each erasure in force, with the UTC day it took effect.
  const inForce = new Map<string, string>();
  const dayOf = (at: Date) => at.toISOString().slice(0, 10);
  for (const cls of ["situation", "feature", "offer"] as const) {
    const rows = await sql.unsafe<{ id: string; tombstoned_at: Date }[]>(
      `SELECT id, tombstoned_at FROM conditions.${cls} WHERE tombstone_reason = 'rights_revoked'`,
    );
    for (const r of rows) inForce.set(`id:${r.id}`, dayOf(r.tombstoned_at));
  }
  for (const r of await sql<{ canonical_id: string; tombstoned_at: Date }[]>`
    SELECT canonical_id, max(tombstoned_at) AS tombstoned_at
      FROM conditions.federation_tombstone WHERE expires_at > ${now}
     GROUP BY canonical_id`) {
    inForce.set(`canonical:${r.canonical_id}`, dayOf(r.tombstoned_at));
  }
  // Only an erasure not yet applied sends the night through the kept files:
  // each file is rewritten once per erasure, not every night it is in force.
  const applied = new Set(
    (await sql<{ key: string }[]>`SELECT key FROM conditions.archive_erasure`).map((r) => r.key),
  );
  const ended = [...applied].filter((key) => !inForce.has(key));
  if (ended.length > 0) await sql`DELETE FROM conditions.archive_erasure WHERE key = ANY(${ended})`;
  const pending = [...inForce.keys()].filter((key) => !applied.has(key));
  if (pending.length === 0) return 0;

  let removed = 0;
  let failed = false;
  for (const name of (await readdir(dir)).sort()) {
    const match = DATED_ARCHIVE.exec(name);
    if (match === null) continue;
    const fileDay = name.slice(-"YYYY-MM-DD.parquet".length, -".parquet".length);
    const erased = new Set(
      pending.filter((key) => {
        const day = inForce.get(key);
        return day !== undefined && day >= fileDay;
      }),
    );
    if (erased.size === 0) continue;
    const drop = (key: ArchiveRowKey) =>
      erased.has(`id:${key.id}`) || erased.has(`canonical:${key.canonicalId}`);
    const cls = match[1] as RecordClass;
    const file = path.join(dir, name);
    const temp = `${file}.${randomUUID()}.tmp`;
    try {
      const dropped = await pruneRecordArchive(cls, file, drop, () => fileWriter(temp));
      if (dropped === 0) continue;
      const alias = path.join(dir, latestArchiveFileName(cls));
      const aliased = await sameFile(alias, file);
      await rename(temp, file);
      if (aliased) {
        const aliasTemp = `${alias}.${randomUUID()}.tmp`;
        await link(file, aliasTemp);
        await rename(aliasTemp, alias);
      }
      // The file peers fetch is checked against what it holds now.
      const { size } = await stat(file);
      await sql`
        UPDATE conditions.archive_file SET sha256 = ${await sha256Of(file)}, bytes = ${size}
         WHERE file_name = ${name}`;
      removed += dropped;
      coreLog.info(`[archive] removed ${dropped} erased record(s) from ${file}`);
    } catch (err) {
      failed = true;
      await rm(temp, { force: true }).catch(() => {});
      coreLog.error(`[archive] failed to remove erased records from ${file}`, err);
    }
  }
  // An erasure is applied once every file is free of it; a file that failed
  // keeps it pending, and the next night tries every file again.
  if (!failed) {
    await sql`
      INSERT INTO conditions.archive_erasure (key)
      SELECT unnest(${pending}::text[]) ON CONFLICT DO NOTHING`;
  }
  return removed;
}

/** Dated archive files kept by default: as far back as a Tier 1 peer's backfill window. */
const DEFAULT_KEEP_NIGHTS = 30;

/** How many nights of dated files to keep (`OPENCONDITIONS_ARCHIVE_KEEP_NIGHTS`; 0 keeps all). */
export function archiveKeepNights(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env["OPENCONDITIONS_ARCHIVE_KEEP_NIGHTS"];
  const n = raw == null || raw === "" ? Number.NaN : Number(raw);
  return Number.isInteger(n) && n >= 0 ? n : DEFAULT_KEEP_NIGHTS;
}

/**
 * Deletes the dated files of every night but the newest `keepNights`, all
 * classes alike; the stable names point at the newest night and stay.
 */
async function pruneOldNights(dir: string, keepNights: number): Promise<void> {
  if (keepNights === 0) return;
  const dated = (await readdir(dir)).flatMap((name) => {
    const match = DATED_ARCHIVE.exec(name);
    return match === null ? [] : [{ name, day: name.slice(-"YYYY-MM-DD.parquet".length, -8) }];
  });
  const kept = new Set([...new Set(dated.map((f) => f.day))].sort().slice(-keepNights));
  for (const { name, day } of dated) {
    if (!kept.has(day)) await rm(path.join(dir, name), { force: true });
  }
}

/** The SHA-256 (hex) of a file's bytes. */
async function sha256Of(file: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk as Buffer);
  return hash.digest("hex");
}

/**
 * Notes the night's files as the archive a peer fetches (`archive_file`):
 * each class's dated file, its SHA-256 and size, and when the build began.
 */
async function recordArchiveFiles(
  sql: Sql,
  result: ArchiveBuildResult,
  builtAt: string,
): Promise<void> {
  const files = await Promise.all(
    ARCHIVE_CLASSES.map(async (cls) => ({
      cls,
      name: path.basename(result[cls].path),
      sha256: await sha256Of(result[cls].path),
      bytes: result[cls].bytes,
    })),
  );
  await sql`
    INSERT INTO conditions.archive_file (record_class, file_name, sha256, bytes, built_at)
    SELECT c, n, h, b, ${builtAt}
      FROM unnest(${files.map((f) => f.cls)}::text[], ${files.map((f) => f.name)}::text[],
                  ${files.map((f) => f.sha256)}::text[], ${files.map((f) => f.bytes)}::bigint[])
        AS f(c, n, h, b)
    ON CONFLICT (record_class) DO UPDATE SET
      file_name = excluded.file_name, sha256 = excluded.sha256, bytes = excluded.bytes,
      built_at = excluded.built_at`;
}

async function sameFile(a: string, b: string): Promise<boolean> {
  try {
    const [sa, sb] = await Promise.all([stat(a), stat(b)]);
    return sa.ino === sb.ino && sa.dev === sb.dev;
  } catch {
    return false;
  }
}

/**
 * Builds the nightly static archive: one GeoParquet file per record class
 * (`archive-<class>-YYYY-MM-DD.parquet`), the live situations, features and
 * offers and the latest reading of every series, and points the class's
 * stable name (`archive-<class>.parquet`) at it, and notes the dated files
 * with their SHA-256 as the archive peers fetch (`archive_file`). All four
 * read one repeatable-read snapshot. The writer applies the published view
 * (`publishedRecords`: no peer's copies, on-demand answers, fused rows or
 * restricted sources, nothing tombstoned or out of date, crowd records only once
 * corroborated, public licences, reporters stripped, a source's extras only
 * when the source federates them), so the artifact carries what a peer may
 * receive. A polled feed's change-only reading is dated by its source's
 * polling (`withPolledValidity`): one whose source stopped is out of date.
 *
 * Best-effort: an unwritable or misconfigured output dir is logged and
 * swallowed (returns `null`) so a failed archive write never crashes the
 * scheduler, and no stable name moves unless every class was written.
 */
export async function buildDailyArchive(
  sql: Sql,
  deps: ArchiveBuildDeps = {},
): Promise<ArchiveBuildResult | null> {
  const now = (deps.now ?? (() => new Date()))();
  const nowIso = now.toISOString();
  const day = nowIso.slice(0, 10);
  const dir = resolveOutputDir(deps.outputDir);
  const registry = deps.registry ?? productionRegistry();
  const temporary: string[] = [];
  try {
    await mkdir(dir, { recursive: true });
    const sources = await sql<{ id: string; extras_federate: boolean; restricted: boolean }[]>`
      SELECT id, extras_federate, restricted FROM conditions.source
       WHERE extras_federate OR restricted`;
    const federated = new Set(sources.filter((s) => s.extras_federate).map((s) => s.id));
    const restricted = new Set(sources.filter((s) => s.restricted).map((s) => s.id));
    const opts = {
      federateExtras: (sourceId: string) => federated.has(sourceId),
      restricted: (sourceId: string) => restricted.has(sourceId),
    };
    const written = {} as Record<RecordClass, { temp: string; path: string }>;
    await sql.begin("isolation level repeatable read read only", async (tx) => {
      for (const cls of ARCHIVE_CLASSES) {
        const outPath = path.join(dir, archiveFileName(cls, day));
        const temp = `${outPath}.${randomUUID()}.tmp`;
        temporary.push(temp);
        await writeRecordArchive(cls, pagesOf(tx, cls, registry), nowIso, fileWriter(temp), opts);
        written[cls] = { temp, path: outPath };
      }
    });
    const result = {} as ArchiveBuildResult;
    for (const cls of ARCHIVE_CLASSES) {
      const { temp, path: outPath } = written[cls];
      const { size: bytes } = await stat(temp);
      await rename(temp, outPath);
      result[cls] = { path: outPath, bytes };
    }
    // The stable names move last, each atomically, once every dated file exists.
    for (const cls of ARCHIVE_CLASSES) {
      const alias = path.join(dir, latestArchiveFileName(cls));
      const aliasTemp = `${alias}.${randomUUID()}.tmp`;
      temporary.push(aliasTemp);
      await link(result[cls].path, aliasTemp);
      await rename(aliasTemp, alias);
    }
    await recordArchiveFiles(sql, result, nowIso);
    for (const cls of ARCHIVE_CLASSES) {
      coreLog.info(`[archive] wrote ${result[cls].path} (${result[cls].bytes} bytes)`);
    }
    try {
      await pruneOldNights(dir, deps.keepNights ?? archiveKeepNights());
    } catch (err) {
      coreLog.error(`[archive] failed to remove old nights from ${dir}`, err);
    }
    try {
      await pruneErasedArchives(sql, dir, nowIso);
    } catch (err) {
      coreLog.error(`[archive] failed to remove erased records from ${dir}`, err);
    }
    return result;
  } catch (err) {
    await Promise.all(temporary.map((t) => rm(t, { force: true }).catch(() => {})));
    coreLog.error(`[archive] failed to write the ${day} archive in ${dir}`, err);
    return null;
  }
}
