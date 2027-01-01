import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { link, mkdir, readdir, rename, rm, stat } from "node:fs/promises";
import path from "node:path";
import {
  recordWithheld,
  type SourceExit,
  withheldFrom,
  withPolledValidity,
} from "@openconditions/core";
import { coreLog, scanLatestObservations, scanRecords } from "@openconditions/core/server";
import { type RecordClass, type Registry, sha256Hex } from "@openconditions/model";
import { productionRegistry } from "@openconditions/model-registry";
import {
  type ArchivableRecord,
  type ArchiveRowKey,
  pruneRecordArchive,
  writeRecordArchive,
} from "@openconditions/publishers";
import { readInstanceRevision } from "@openconditions/storage";
import { fileWriter } from "hyparquet-writer";
import type postgres from "postgres";
import { runner } from "../query-runner.js";

type Sql = postgres.Sql;

/** Where archive files land when no dir is configured. Deliberately a local
 * path — object storage / S3 upload is operator infra, not wired here. */
const DEFAULT_ARCHIVE_DIR = "./data/archive";

/** The archive's classes, one file each: each class has its own columns. */
const ARCHIVE_CLASSES: readonly RecordClass[] = ["situation", "feature", "offer", "observation"];

/** The dated file of a class's archive. */
const archiveFileName = (cls: RecordClass, day: string) => `archive-${cls}-${day}.parquet`;

/** The stable name of a class's latest archive, which a peer fetches. */
const latestArchiveFileName = (cls: RecordClass) => `archive-${cls}.parquet`;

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

/** Where the archives are written and served from. */
export function archiveDir(override?: string): string {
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
  const db = runner(tx);
  for await (const page of scanLatestObservations(tx)) {
    yield await withPolledValidity(db, registry, page);
  }
}

/** What the last night's files take, which tonight's take again beside them; 0 before the first. */
export async function lastArchiveBytes(dir = archiveDir()): Promise<number> {
  const sizes = await Promise.all(
    ARCHIVE_CLASSES.map((cls) =>
      stat(path.join(dir, latestArchiveFileName(cls))).then(
        ({ size }) => size,
        () => 0,
      ),
    ),
  );
  return sizes.reduce((sum, size) => sum + size, 0);
}

const DATED_ARCHIVE = /^archive-(situation|feature|offer|observation)-\d{4}-\d{2}-\d{2}\.parquet$/;

/** Something that has to leave the kept files: an erased record, or a source withheld since. */
interface Withdrawal {
  /** What `archive_erasure` remembers it by, once no kept file holds it: an erasure's is the record id's digest. */
  key: string;
  /** The UTC day it took effect: a file of a later day was built without it. */
  day: string;
  /** The withheld source. A file that cannot be freed of one goes whole. */
  sourceId?: string;
  /** Only what this instance worked out of the source's data goes. */
  derivedOnly?: true;
}

const dayOf = (at: Date) => at.toISOString().slice(0, 10);

/** The erasures in force, by the digest of the whole record id. */
async function erasuresInForce(sql: Sql, now: string): Promise<Withdrawal[]> {
  const inForce = new Map<string, string>();
  for (const cls of ["situation", "feature", "offer"] as const) {
    const rows = await sql.unsafe<{ id: string; tombstoned_at: Date }[]>(
      `SELECT id, tombstoned_at FROM conditions.${cls} WHERE tombstone_reason = 'rights_revoked'
         AND conditions.federation_is_own(record, access_mode)`,
    );
    for (const r of rows) inForce.set(sha256Hex(r.id), dayOf(r.tombstoned_at));
  }
  for (const r of await sql<{ record_id_hash: string; tombstoned_at: Date }[]>`
    SELECT record_id_hash, tombstoned_at FROM conditions.federation_tombstone
     WHERE peer_instance_id = '' AND expires_at > ${now}`) {
    const day = dayOf(r.tombstoned_at);
    if ((inForce.get(r.record_id_hash) ?? "") < day) inForce.set(r.record_id_hash, day);
  }
  return [...inForce].map(([key, day]) => ({ key, day }));
}

/**
 * The sources whose data went into archives here and is withheld from copies
 * now, each since its own instant; of one withheld from products alone, the
 * records derived from it.
 */
async function sourcesWithdrawn(sql: Sql): Promise<Withdrawal[]> {
  const copy = sql.unsafe(withheldFrom("s", "copy"));
  const rows = await sql<{ id: string; since: Date; derived: boolean }[]>`
    SELECT s.id, NOT (${copy}) AS derived,
           CASE WHEN ${copy} THEN s.copy_withheld_since ELSE s.effective_since END AS since
      FROM conditions.source s
     WHERE s.effective_reason IN ('terms', 'evidence', 'operator')
       AND (${sql.unsafe(withheldFrom("s", "share_derived"))} OR ${copy})`;
  return rows.flatMap(({ id, since, derived }) =>
    since === null
      ? []
      : {
          key: sha256Hex(`${derived ? "derived" : "source"} ${id} ${since.toISOString()}`),
          day: dayOf(since),
          sourceId: id,
          ...(derived ? { derivedOnly: true as const } : {}),
        },
  );
}

/**
 * Takes erased records, and all records of a source withheld since, out of the
 * dated archive files kept in `dir`, which may predate either. An erasure
 * matches the entire record id, even when the
 * source publishes several classes under the same native id. The stable
 * name moves with the dated file.
 * A file dated after a withdrawal's day was built
 * without it and is not read for it. Best-effort per file: one that cannot
 * be rewritten is logged and tried again the next night, unless it holds a
 * withheld source's records: it is then removed, since it is served as it is.
 */
export async function pruneWithdrawnArchives(sql: Sql, dir: string, now: string): Promise<number> {
  const inForce = [...(await erasuresInForce(sql, now)), ...(await sourcesWithdrawn(sql))];
  // Only what is not yet applied sends the night through the kept files:
  // each file is rewritten once for it, not every night it is in force.
  const applied = new Set(
    (await sql<{ key: string }[]>`SELECT key FROM conditions.archive_erasure`).map((r) => r.key),
  );
  const known = new Set(inForce.map(({ key }) => key));
  const ended = [...applied].filter((key) => !known.has(key));
  if (ended.length > 0) {
    await sql.begin((tx) => tx`DELETE FROM conditions.archive_erasure WHERE key = ANY(${ended})`);
  }
  const pending = inForce.filter(({ key }) => !applied.has(key));
  if (pending.length === 0) return 0;

  let removed = 0;
  let failed = false;
  for (const name of (await namesIn(dir)).sort()) {
    const match = DATED_ARCHIVE.exec(name);
    if (match === null) continue;
    const fileDay = name.slice(-"YYYY-MM-DD.parquet".length, -".parquet".length);
    const due = pending.filter(({ day }) => day >= fileDay);
    if (due.length === 0) continue;
    const erased = new Set(due.flatMap(({ key, sourceId }) => (sourceId ? [] : key)));
    const of = (derivedOnly: boolean) =>
      new Set(
        due.flatMap((w) =>
          w.sourceId && (w.derivedOnly ?? false) === derivedOnly ? w.sourceId : [],
        ),
      );
    const withheld = of(false);
    const underived = of(true);
    const drop = ({ id, sourceId, origin }: ArchiveRowKey) =>
      withheld.has(sourceId) ||
      (origin === "derived" && underived.has(sourceId)) ||
      (erased.size > 0 && erased.has(sha256Hex(id)));
    const cls = match[1] as RecordClass;
    const file = path.join(dir, name);
    const alias = path.join(dir, latestArchiveFileName(cls));
    const temp = `${file}.${randomUUID()}.tmp`;
    try {
      const dropped = await pruneRecordArchive(cls, file, drop, () => fileWriter(temp));
      if (dropped === 0) continue;
      const aliased = await sameFile(alias, file);
      await rename(temp, file);
      if (aliased) {
        const aliasTemp = `${alias}.${randomUUID()}.tmp`;
        await link(file, aliasTemp);
        await rename(aliasTemp, alias);
      }
      // The file peers fetch is checked against what it holds now.
      const { size } = await stat(file);
      const digest = await sha256Of(file);
      await sql.begin(
        (tx) => tx`
        UPDATE conditions.archive_file SET sha256 = ${digest}, bytes = ${size}
         WHERE file_name = ${name}`,
      );
      removed += dropped;
      coreLog.info(`[archive] took ${dropped} withdrawn record(s) out of ${file}`);
    } catch (err) {
      await rm(temp, { force: true }).catch(() => {});
      coreLog.error(`[archive] failed to take withdrawn records out of ${file}`, err);
      if (withheld.size === 0 && underived.size === 0) {
        failed = true;
        continue;
      }
      if (await sameFile(alias, file)) await rm(alias, { force: true });
      await rm(file, { force: true });
      await sql.begin((tx) => tx`DELETE FROM conditions.archive_file WHERE file_name = ${name}`);
      coreLog.warn(`[archive] removed ${file}: it may hold records of a withheld source`);
    }
  }
  // A withdrawal is applied once every file is free of it; a file that failed
  // keeps it pending, and the next night tries every file again.
  if (!failed) {
    await sql.begin(
      (tx) => tx`
      INSERT INTO conditions.archive_erasure (key)
      SELECT unnest(${pending.map(({ key }) => key)}::text[]) ON CONFLICT DO NOTHING`,
    );
  }
  return removed;
}

/** The names in `dir`; none before the first archive made it. */
async function namesIn(dir: string): Promise<string[]> {
  try {
    return await readdir(dir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
}

/** Dated archive files kept by default: as far back as a Tier 1 peer reads the outbox. */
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

/** One class's file of the night, complete under its temporary name. */
interface WrittenArchive {
  temp: string;
  path: string;
  bytes: number;
  sha256: string;
}

/** A use was withdrawn while the archive was built: it may hold what no longer goes out. */
class ArchiveOutdated extends Error {}

/**
 * Puts the night's files in place and notes them as the archive a peer fetches
 * (`archive_file`), unless a use was withdrawn since the build began. The
 * revision stays locked while the names move, so a restriction either comes
 * first and stops this, or withdraws what is in place by then. The
 * stable names move last, each atomically, once every dated file exists.
 */
async function putInPlace(
  sql: Sql,
  dir: string,
  files: Record<RecordClass, WrittenArchive>,
  builtAt: string,
  restrictedRevision: number,
): Promise<void> {
  await sql.begin(async (tx) => {
    const [state] = await tx<{ restricted_revision: string }[]>`
      SELECT restricted_revision FROM conditions.instance_state FOR SHARE`;
    if (Number(state?.restricted_revision ?? 0) !== restrictedRevision) {
      throw new ArchiveOutdated("a use was withdrawn while the archive was built");
    }
    for (const cls of ARCHIVE_CLASSES) await rename(files[cls].temp, files[cls].path);
    for (const cls of ARCHIVE_CLASSES) {
      const alias = path.join(dir, latestArchiveFileName(cls));
      const aliasTemp = `${alias}.${randomUUID()}.tmp`;
      await link(files[cls].path, aliasTemp);
      await rename(aliasTemp, alias);
    }
    const of = <K extends keyof WrittenArchive>(key: K) =>
      ARCHIVE_CLASSES.map((cls) => files[cls][key]);
    await tx`
      INSERT INTO conditions.archive_file (record_class, file_name, sha256, bytes, built_at)
      SELECT c, n, h, b, ${builtAt}
        FROM unnest(${[...ARCHIVE_CLASSES]}::text[],
                    ${of("path").map((file) => path.basename(file))}::text[],
                    ${of("sha256")}::text[], ${of("bytes")}::bigint[])
          AS f(c, n, h, b)
      ON CONFLICT (record_class) DO UPDATE SET
        file_name = excluded.file_name, sha256 = excluded.sha256, bytes = excluded.bytes,
        built_at = excluded.built_at`;
  });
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
 * sources withheld from copies, nothing tombstoned or out of date, crowd records only once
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
  const dir = archiveDir(deps.outputDir);
  const registry = deps.registry ?? productionRegistry();
  try {
    await mkdir(dir, { recursive: true });
    const result = await buildCurrent(sql, dir, registry, nowIso);
    for (const cls of ARCHIVE_CLASSES) {
      coreLog.info(`[archive] wrote ${result[cls].path} (${result[cls].bytes} bytes)`);
    }
    try {
      await pruneOldNights(dir, deps.keepNights ?? archiveKeepNights());
    } catch (err) {
      coreLog.error(`[archive] failed to remove old nights from ${dir}`, err);
    }
    try {
      await pruneWithdrawnArchives(sql, dir, nowIso);
    } catch (err) {
      coreLog.error(`[archive] failed to take withdrawn records out of ${dir}`, err);
    }
    return result;
  } catch (err) {
    coreLog.error(`[archive] failed to write the ${day} archive in ${dir}`, err);
    return null;
  }
}

/** Builds that a restriction may outdate before the night is given up. */
const BUILD_ATTEMPTS = 3;

/** One build of every class, begun again when a use is withdrawn meanwhile. */
async function buildCurrent(
  sql: Sql,
  dir: string,
  registry: Registry,
  now: string,
): Promise<ArchiveBuildResult> {
  for (let attempt = 1; ; attempt++) {
    const temporary: string[] = [];
    try {
      // Read before the sources: a restriction after it is seen at the end.
      const { restrictedRevision } = await readInstanceRevision(sql);
      const sources = await sql<{ id: string; extras_federate: boolean; withheld: SourceExit[] }[]>`
        SELECT id, extras_federate, withheld FROM conditions.source
         WHERE extras_federate OR cardinality(withheld) > 0`;
      const federated = new Set(sources.filter((s) => s.extras_federate).map((s) => s.id));
      const withheld = new Map(sources.map((s) => [s.id, s.withheld]));
      const opts = {
        federateExtras: (sourceId: string) => federated.has(sourceId),
        withheld: (sourceId: string, origin: string) =>
          recordWithheld(withheld.get(sourceId) ?? [], origin, "copy"),
      };
      const files = {} as Record<RecordClass, WrittenArchive>;
      await sql.begin("isolation level repeatable read read only", async (tx) => {
        for (const cls of ARCHIVE_CLASSES) {
          const outPath = path.join(dir, archiveFileName(cls, now.slice(0, 10)));
          const temp = `${outPath}.${randomUUID()}.tmp`;
          temporary.push(temp);
          await writeRecordArchive(cls, pagesOf(tx, cls, registry), now, fileWriter(temp), opts);
          const { size } = await stat(temp);
          files[cls] = { temp, path: outPath, bytes: size, sha256: await sha256Of(temp) };
        }
      });
      await putInPlace(sql, dir, files, now, restrictedRevision);
      return Object.fromEntries(
        ARCHIVE_CLASSES.map((cls) => [cls, { path: files[cls].path, bytes: files[cls].bytes }]),
      ) as ArchiveBuildResult;
    } catch (err) {
      await Promise.all(temporary.map((t) => rm(t, { force: true }).catch(() => {})));
      if (!(err instanceof ArchiveOutdated) || attempt === BUILD_ATTEMPTS) throw err;
      coreLog.warn(`[archive] ${err.message}; building it again`);
    }
  }
}
