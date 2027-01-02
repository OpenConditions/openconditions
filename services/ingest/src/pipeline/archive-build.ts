import { mkdir, rename, rm, stat } from "node:fs/promises";
import path from "node:path";
import {
  recordWithheld,
  type SourceExit,
  withheldFrom,
  withPolledValidity,
} from "@openconditions/core";
import {
  coreLog,
  Erasures,
  scanLatestObservations,
  scanRecords,
  standingErasures,
} from "@openconditions/core/server";
import { contentHash, type RecordClass, type Registry, sha256Hex } from "@openconditions/model";
import { productionRegistry } from "@openconditions/model-registry";
import {
  type ArchivableRecord,
  type ArchiveRow,
  type ArchiveRowFate,
  archiveBuild,
  writeRecordArchive,
} from "@openconditions/publishers";
import { readInstanceRevision } from "@openconditions/storage";
import { fileWriter } from "hyparquet-writer";
import type postgres from "postgres";
import { runner } from "../query-runner.js";
import {
  ARCHIVE_CLASSES,
  alignLatest,
  archiveState,
  archiveStates,
  datedName,
  exclusively,
  freeArchives,
  latestName,
  newestNight,
  pruneOldNights,
  removeLeftovers,
  settle,
  sha256Of,
  temporaryName,
} from "./archive-files.js";
import { archiveRecovery } from "./archive-recovery.js";

type Sql = postgres.Sql;

/** Where archive files land when no dir is configured. Deliberately a local
 * path — object storage / S3 upload is operator infra, not wired here. */
const DEFAULT_ARCHIVE_DIR = "./data/archive";

export interface ArchiveBuildDeps {
  /** Recheck the space budget between pages and before publishing a completed file. */
  progress?: (bytes: number) => Promise<void>;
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
  at: string,
): AsyncIterable<readonly ArchivableRecord[]> {
  const pages =
    cls === "observation" ? polledPages(tx, registry, at) : scanRecords(tx, cls, { at });
  return pages as AsyncIterable<readonly ArchivableRecord[]>;
}

/** The latest readings, each with the validity its source's polling gives it. */
async function* polledPages(
  tx: postgres.TransactionSql,
  registry: Registry,
  at: string,
): AsyncGenerator<Record<string, unknown>[]> {
  const db = runner(tx);
  for await (const page of scanLatestObservations(tx, { at })) {
    yield await withPolledValidity(db, registry, page);
  }
}

/** What the last night's files take, which tonight's take again beside them; 0 before the first. */
export async function lastArchiveBytes(dir = archiveDir()): Promise<number> {
  const sizes = await Promise.all(
    ARCHIVE_CLASSES.map((cls) =>
      stat(path.join(dir, latestName(cls))).then(
        ({ size }) => size,
        () => 0,
      ),
    ),
  );
  return sizes.reduce((sum, size) => sum + size, 0);
}

/** What may be in no archive file now. */
interface Withdrawn {
  /** All of it in one digest, which any withdrawal changes, and the end of one; undefined for nothing. */
  digest: string | undefined;
  erasures: Erasures;
  history: readonly { namespace: string; target: string; marker: string }[];
  /** The sources withheld from copies, and those of which only what was derived is. */
  sources: ReadonlySet<string>;
  derived: ReadonlySet<string>;
}

/**
 * Everything that was taken away from archives: the erasures that stand, the
 * sources whose data went into archives here and is withheld from copies now, each
 * since its own instant, and those of which only the records worked out here are.
 */
async function withdrawnNow(sql: Sql): Promise<Withdrawn> {
  const erasures = await standingErasures(sql);
  const copy = sql.unsafe(withheldFrom("s", "copy"));
  const rows = await sql<{ id: string; since: Date | null; derived: boolean }[]>`
    SELECT s.id, NOT (${copy}) AS derived,
           CASE WHEN ${copy} THEN s.copy_withheld_since ELSE s.effective_since END AS since
      FROM conditions.source s
     WHERE s.effective_reason IN ('terms', 'evidence', 'operator')
       AND (${sql.unsafe(withheldFrom("s", "share_derived"))} OR ${copy})`;
  const sources = rows.flatMap(({ id, since, derived }) =>
    since === null
      ? []
      : {
          id,
          derived,
          key: `${derived ? "derived" : "source"} ${id} ${since.toISOString()}`,
        },
  );
  const history = await sql<{ namespace: string; target: string; marker: string }[]>`
    SELECT namespace, target, marker FROM conditions.archive_withdrawal ORDER BY generation`;
  const keys = [
    ...erasures.keys,
    ...sources.map(({ key }) => key),
    ...history.map(({ namespace, target, marker }) => `${namespace} ${target} ${marker}`),
  ];
  return {
    digest: keys.length === 0 ? undefined : sha256Hex(keys.sort().join("\n")),
    erasures,
    history,
    sources: new Set(sources.filter((s) => !s.derived).map((s) => s.id)),
    derived: new Set(sources.filter((s) => s.derived).map((s) => s.id)),
  };
}

/**
 * A dated file remains subject to each withdrawal since it was built, even
 * after a lift. A build before the first withdrawal has no generation. Its
 * date, file times and the clocks of the polls are not evidence of permission.
 */
function fateOf({ erasures, sources, derived, history }: Withdrawn) {
  let previous: string | undefined;
  let older: Erasures | undefined;
  const all = new Set<string>();
  const products = new Set<string>();
  const extras = new Set<string>();
  return (
    { sourceId, origin, record: json }: ArchiveRow,
    generation: string | undefined,
  ): ArchiveRowFate => {
    if (!older || generation !== previous) {
      previous = generation;
      // Unknown markers (for example after restoring a different backup)
      // provide no proof. Check the entire history in that case.
      const cutoff = history.findIndex((entry) => entry.marker === generation);
      all.clear();
      products.clear();
      extras.clear();
      const records = [];
      for (const entry of history.slice(cutoff + 1)) {
        if (entry.target === "source") all.add(entry.namespace);
        else if (entry.target === "derived") products.add(entry.namespace);
        else if (entry.target === "extras") extras.add(entry.namespace);
        else records.push({ namespace: entry.namespace, digest: entry.target, statement: null });
      }
      older = new Erasures(records);
    }
    if (sources.has(sourceId) || all.has(sourceId)) return "drop";
    if (origin === "derived" && (derived.has(sourceId) || products.has(sourceId))) return "drop";
    const stripExtras = extras.has(sourceId);
    if (!stripExtras && !erasures.mayConcern(json) && !older.mayConcern(json)) return "keep";
    const record = JSON.parse(json) as ArchivableRecord;
    if (erasures.concern(record) || older.concern(record)) return "drop";
    const bare = older.withoutRelations(erasures.withoutRelations(record));
    if (stripExtras && bare.extras !== undefined) {
      const { extras: _extras, ...rest } = bare;
      return { ...rest, contentHash: contentHash(rest) };
    }
    return bare === record ? "keep" : bare;
  };
}

/** Withdrawals that may come in while the kept files are gone over, before it is left to the next run. */
const RECONCILE_ATTEMPTS = 3;

/**
 * Takes what was withdrawn (see {@link withdrawnNow}) out of the archive files
 * kept in `dir`, and brings the stable names and the listing peers go by
 * (`archive_file`) to what is there. Each file is noted last (`archive_erasure`),
 * with all that was withdrawn by then, in the transaction that lists the files
 * again, once every name it is served under, its contents and the listing were
 * checked, and only if nothing else was withdrawn since: a run cut short at any
 * point is begun again by the next one. A file so noted costs no later run a look
 * into it until more is withdrawn, and one that is not, as after a backup of the
 * directory or of the database was restored, is looked into. Returns how many rows
 * went.
 */
export function pruneWithdrawnArchives(sql: Sql, dir: string): Promise<number> {
  return exclusively(dir, () => reconcileArchives(sql, dir));
}

/** The files of a build, which hold nothing that was withdrawn at `restrictedRevision`. */
interface Built {
  states: readonly string[];
  restrictedRevision: number;
}

async function reconcileArchives(sql: Sql, dir: string, built?: Built): Promise<number> {
  await removeLeftovers(dir);
  let rows = 0;
  for (let attempt = 1; attempt <= RECONCILE_ATTEMPTS; attempt++) {
    const { restrictedRevision } = await readInstanceRevision(sql);
    const withdrawn = await withdrawnNow(sql);
    const noteOf = (state = "") => sha256Hex(`${withdrawn.digest} ${state}`);
    if (withdrawn.digest !== undefined) {
      const noted = new Set(
        (await sql<{ key: string }[]>`SELECT key FROM conditions.archive_erasure`).map(
          (row) => row.key,
        ),
      );
      const states = await archiveStates(dir);
      const clean = built?.restrictedRevision === restrictedRevision ? built.states : [];
      const freed = await freeArchives(
        dir,
        fateOf(withdrawn),
        (names) =>
          names.some((name) => clean.includes(states.get(name) ?? "")) ||
          names.every((name) => noted.has(noteOf(states.get(name)))),
      );
      rows += freed.rows;
      if (!freed.whole) return rows;
    }
    const recovery = await archiveRecovery(sql);
    const files =
      recovery && recovery.state !== "ready"
        ? []
        : await listingOf(dir, await publicationChoice(sql, recovery?.restored));
    const states = withdrawn.digest === undefined ? [] : (await archiveStates(dir)).values();
    const notes = [...states].map(noteOf);
    const settled = await sql.begin(async (tx) => {
      if (!(await stillAt(tx, restrictedRevision))) return false;
      await alignLatest(dir, files);
      await list(tx, files);
      await tx`DELETE FROM conditions.archive_erasure WHERE key <> ALL(${notes}::text[])`;
      await tx`
        INSERT INTO conditions.archive_erasure (key)
        SELECT unnest(${notes}::text[]) ON CONFLICT DO NOTHING`;
      return true;
    });
    if (settled) return rows;
  }
  coreLog.warn(
    "[archive] more was withdrawn while the kept files were gone over; left to the next run",
  );
  return rows;
}

/** One file of the archive a peer fetches, as it is listed. */
interface ListedFile {
  recordClass: RecordClass;
  fileName: string;
  sha256: string;
  bytes: number;
  builtAt: string;
}

/** Only a build from this recovery and this choice of origins can be listed.
 * Neither a file's date nor a poll after the build proves its coverage. */
async function publicationChoice(
  sql: Sql | postgres.TransactionSql,
  restored: string | undefined,
): Promise<string | undefined> {
  const rows = await sql`
    SELECT source_id, generation, origin, chosen_at FROM conditions.source_authority
     ORDER BY source_id COLLATE "C"`;
  if (restored !== undefined) return sha256Hex(JSON.stringify({ rows, restored }));
  return rows.length ? sha256Hex(JSON.stringify(rows)) : undefined;
}

/** The newest whole night in `dir` as it is listed; empty when there is none, or it does not say when it was built. */
async function listingOf(dir: string, authority: string | undefined): Promise<ListedFile[]> {
  const night = await newestNight(dir);
  if (night === undefined) return [];
  await settle(dir);
  const files = await Promise.all(
    [...night].map(async ([recordClass, file]) => {
      const build = await archiveBuild(file).catch(() => undefined);
      if (build?.builtAt === undefined || build.partial || build.authority !== authority)
        return undefined;
      const { builtAt } = build;
      const [{ size }, sha256] = await Promise.all([stat(file), sha256Of(file)]);
      return { recordClass, fileName: path.basename(file), sha256, bytes: size, builtAt };
    }),
  );
  const listed = files.filter((file) => file !== undefined);
  return listed.length === files.length ? listed : [];
}

/** Makes `files` the archive a peer fetches, and nothing else. */
async function list(tx: postgres.TransactionSql, files: readonly ListedFile[]): Promise<void> {
  await tx`
    DELETE FROM conditions.archive_file
     WHERE file_name <> ALL(${files.map((file) => file.fileName)}::text[])`;
  for (const { recordClass, fileName, sha256, bytes, builtAt } of files) {
    await tx`
      INSERT INTO conditions.archive_file (record_class, file_name, sha256, bytes, built_at)
      VALUES (${recordClass}, ${fileName}, ${sha256}, ${bytes}, ${builtAt})
      ON CONFLICT (record_class) DO UPDATE SET
        file_name = excluded.file_name, sha256 = excluded.sha256, bytes = excluded.bytes,
        built_at = excluded.built_at`;
  }
}

/**
 * Whether nothing was withdrawn since `restrictedRevision`. The revision stays
 * locked until `tx` ends, so a withdrawal either came first and is seen here, or
 * comes after and finds what `tx` did.
 */
async function stillAt(tx: postgres.TransactionSql, restrictedRevision: number): Promise<boolean> {
  const [state] = await tx<{ restricted_revision: string }[]>`
    SELECT restricted_revision FROM conditions.instance_state FOR SHARE`;
  return Number(state?.restricted_revision ?? 0) === restrictedRevision;
}

/** Dated archive files kept by default: as far back as a Tier 1 peer reads the outbox. */
const DEFAULT_KEEP_NIGHTS = 30;

/** How many nights of dated files to keep (`OPENCONDITIONS_ARCHIVE_KEEP_NIGHTS`; 0 keeps all). */
export function archiveKeepNights(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env["OPENCONDITIONS_ARCHIVE_KEEP_NIGHTS"];
  const n = raw == null || raw === "" ? Number.NaN : Number(raw);
  return Number.isInteger(n) && n >= 0 ? n : DEFAULT_KEEP_NIGHTS;
}

/** One class's file of the night, complete under its temporary name. */
interface WrittenArchive extends ListedFile {
  temp: string;
}

/** A use was withdrawn while the archive was built: it may hold what no longer goes out. */
class ArchiveOutdated extends Error {}

/**
 * Puts the night's files in place and lists a complete night for peers,
 * unless a use was withdrawn or a record erased since the build began
 * ({@link stillAt}). The stable names move last, each in one step, once every
 * dated file exists.
 */
async function putInPlace(
  sql: Sql,
  dir: string,
  files: readonly WrittenArchive[],
  restrictedRevision: number,
  partial: boolean,
): Promise<void> {
  await sql.begin(async (tx) => {
    if (!(await stillAt(tx, restrictedRevision))) {
      throw new ArchiveOutdated("a use was withdrawn while the archive was built");
    }
    const placeOf = ({ fileName }: ListedFile) => path.join(dir, fileName);
    for (const file of files) await rename(file.temp, placeOf(file));
    // The federation manifest has no way to report missing feeds. A partial
    // night gets dated files only, even if the last feed returned mid-build.
    const listed = partial ? [] : files;
    await alignLatest(dir, listed);
    await list(tx, listed);
  });
}

/**
 * Builds the nightly static archive: one GeoParquet file per record class
 * (`archive-<class>-YYYY-MM-DD.parquet`), the live situations, features and
 * offers and the latest reading of every series. A complete build gets
 * stable names (`archive-<class>.parquet`) and a listing with SHA-256
 * digests for peers (`archive_file`). After restore a build waits for
 * approved feeds for up to seven days, then omits unconfirmed feeds. All four
 * read one repeatable-read snapshot of what the lists give at the time of the build
 * (`scanRecords`, `scanLatestObservations`): nothing that ended or expired, nor what
 * its source's polls no longer carry. The writer applies the published view
 * (`publishedRecords`: no peer's copies, on-demand answers, fused rows or
 * sources withheld from copies, crowd records only once
 * corroborated, public licences, reporters stripped, a source's extras only
 * when the source federates them), so the artifact carries what a peer may
 * receive. A polled feed's change-only reading is dated by its source's
 * polling (`withPolledValidity`).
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
  const build = async () => {
    await mkdir(dir, { recursive: true });
    const current = await buildCurrent(sql, dir, registry, nowIso, deps.progress);
    if (!current) return null;
    const { result, built } = current;
    for (const cls of ARCHIVE_CLASSES) {
      coreLog.info(`[archive] wrote ${result[cls].path} (${result[cls].bytes} bytes)`);
    }
    try {
      await pruneOldNights(dir, deps.keepNights ?? archiveKeepNights());
    } catch (err) {
      coreLog.error(`[archive] failed to remove old nights from ${dir}`, err);
    }
    try {
      await reconcileArchives(sql, dir, built);
    } catch (err) {
      coreLog.error(`[archive] failed to take withdrawn records out of ${dir}`, err);
    }
    return result;
  };
  try {
    return await exclusively(dir, build);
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
  progress?: ArchiveBuildDeps["progress"],
): Promise<{ result: ArchiveBuildResult; built: Built } | null> {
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
      const files: WrittenArchive[] = [];
      const state = await sql.begin("isolation level repeatable read read only", async (tx) => {
        const recovery = await archiveRecovery(tx);
        if (recovery?.state === "waiting") return recovery.state;
        // Nothing stored is erased, but the files are what leaves here: they are held to it again.
        const authority = await publicationChoice(tx, recovery?.restored);
        const erasures = await standingErasures(tx);
        const erased = (record: ArchivableRecord) => erasures.concern(record);
        const [cut] = await tx<{ marker: string }[]>`
          SELECT marker FROM conditions.archive_withdrawal ORDER BY generation DESC LIMIT 1`;
        for (const cls of ARCHIVE_CLASSES) {
          const fileName = datedName(cls, now.slice(0, 10));
          const temp = temporaryName(path.join(dir, fileName));
          temporary.push(temp);
          const writer = fileWriter(temp);
          const completed = files.reduce((sum, file) => sum + file.bytes, 0);
          async function* pages() {
            for await (const page of pagesOf(tx, cls, registry, now)) {
              await progress?.(completed + writer.offset);
              yield page;
            }
          }
          await writeRecordArchive(cls, pages(), now, writer, {
            ...opts,
            erased,
            recovery,
            ...(cut && { generation: cut.marker }),
            ...(authority && { authority }),
          });
          await settle(temp);
          const { size } = await stat(temp);
          await progress?.(completed + size);
          const sha256 = await sha256Of(temp);
          files.push({ temp, recordClass: cls, fileName, sha256, bytes: size, builtAt: now });
        }
        return recovery?.state ?? "ready";
      });
      if (state === "waiting") return null;
      await putInPlace(sql, dir, files, restrictedRevision, state === "partial");
      const result = Object.fromEntries(
        files.map(({ recordClass, fileName, bytes }) => [
          recordClass,
          { path: path.join(dir, fileName), bytes },
        ]),
      ) as ArchiveBuildResult;
      const states = await Promise.all(files.map((file) => archiveState(dir, file.fileName)));
      return { result, built: { states, restrictedRevision } };
    } catch (err) {
      await Promise.all(temporary.map((t) => rm(t, { force: true }).catch(() => {})));
      if (!(err instanceof ArchiveOutdated) || attempt === BUILD_ATTEMPTS) throw err;
      coreLog.warn(`[archive] ${err.message}; building it again`);
    }
  }
}
