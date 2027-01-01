import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { link, open, readdir, rename, rm, stat } from "node:fs/promises";
import path from "node:path";
import { coreLog } from "@openconditions/core/server";
import type { RecordClass } from "@openconditions/model";
import {
  type ArchiveRow,
  type ArchiveRowFate,
  pruneRecordArchive,
} from "@openconditions/publishers";
import { fileWriter } from "hyparquet-writer";

/** The archive's classes, one file each: each class has its own columns. */
export const ARCHIVE_CLASSES: readonly RecordClass[] = [
  "situation",
  "feature",
  "offer",
  "observation",
];

/** The dated file of a class's archive. */
export const datedName = (cls: RecordClass, day: string) => `archive-${cls}-${day}.parquet`;

/** The stable name of a class's latest archive, a second link to the newest dated file. */
export const latestName = (cls: RecordClass) => `archive-${cls}.parquet`;

const ARCHIVE = new RegExp(
  `^archive-(${ARCHIVE_CLASSES.join("|")})(?:-(\\d{4}-\\d{2}-\\d{2}))?\\.parquet$`,
);

/** What only a run that was cut short leaves: the directory is served as it is, so it must go too. */
const LEFTOVER = /^archive-.+\.parquet\..+\.tmp$/;

/** A name beside `file` that no reader asks for, to write under before the file takes its place. */
export const temporaryName = (file: string) => `${file}.${randomUUID()}.tmp`;

interface ArchiveName {
  name: string;
  cls: RecordClass;
  /** The UTC day of a dated file; undefined for a stable name. */
  day?: string;
}

/** The archive files in `dir` by name, and nothing else there; none before the first archive made it. */
async function archiveNames(dir: string): Promise<ArchiveName[]> {
  const found = (await namesIn(dir)).flatMap((name) => {
    const [, cls, day] = ARCHIVE.exec(name) ?? [];
    return cls === undefined
      ? []
      : [{ name, cls: cls as RecordClass, ...(day === undefined ? {} : { day }) }];
  });
  return found.sort((a, b) => (a.name < b.name ? -1 : 1));
}

async function namesIn(dir: string): Promise<string[]> {
  try {
    return await readdir(dir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
}

/** Removes what earlier runs left half written. Only for the one run at a time of {@link exclusively}. */
export async function removeLeftovers(dir: string): Promise<void> {
  for (const name of await namesIn(dir)) {
    if (LEFTOVER.test(name)) await rm(path.join(dir, name), { force: true });
  }
}

const running = new Map<string, Promise<unknown>>();

/** Runs `work` on the archives of `dir` once whatever works on them now is done. */
export function exclusively<T>(dir: string, work: () => Promise<T>): Promise<T> {
  const key = path.resolve(dir);
  const before = running.get(key) ?? Promise.resolve();
  const mine = before.then(work, work);
  const settled = mine.catch(() => {});
  running.set(key, settled);
  void settled.then(() => {
    if (running.get(key) === settled) running.delete(key);
  });
  return mine;
}

/** The SHA-256 (hex) of a file's bytes. */
export async function sha256Of(file: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk as Buffer);
  return hash.digest("hex");
}

/** Waits until what was written to a file, or the names in a directory, would outlive a power cut. */
export async function settle(target: string): Promise<void> {
  const handle = await open(target, "r");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/** Makes `name` another name of `file`, in one step for whoever reads it. */
export async function nameAs(file: string, name: string): Promise<void> {
  const temp = temporaryName(name);
  await link(file, temp);
  await rename(temp, name);
}

const inodeOf = async (file: string) => {
  const { dev, ino } = await stat(file);
  return `${dev}:${ino}`;
};

/** How a pass over the kept files went. */
export interface FreedFiles {
  /** Rows that went or lost a reference. */
  rows: number;
  /** Whether every file is known to hold nothing that `fate` does not keep. */
  whole: boolean;
}

/** A replacement, an in-place restore or a changed set of links invalidates the receipt. */
export async function archiveState(dir: string, name: string): Promise<string> {
  const { dev, ino, size, mtimeNs, ctimeNs } = await stat(path.join(dir, name), { bigint: true });
  return `${name} ${dev} ${ino} ${size} ${mtimeNs} ${ctimeNs}`;
}

/**
 * Each archive file in `dir` by its name, with what tells its contents from any
 * it had under that name before: a file put back from a backup is another one.
 */
export async function archiveStates(dir: string): Promise<Map<string, string>> {
  const states = new Map<string, string>();
  for (const { name } of await archiveNames(dir)) {
    states.set(name, await archiveState(dir, name));
  }
  return states;
}

/**
 * Has `fate` decide of every row of the archive files in `dir`, whatever name
 * each goes by, but of those known to be `free`: each file is read once for all
 * its names, and a rewritten one is read back before it takes its place. Its
 * stable name is moved after it ({@link alignLatest}). One that cannot be read or
 * rewritten may hold what has to go, and is served as it is, so it goes whole.
 */
export async function freeArchives(
  dir: string,
  fate: (row: ArchiveRow, generation: string | undefined) => ArchiveRowFate,
  free: (names: readonly string[]) => boolean,
): Promise<FreedFiles> {
  const files = new Map<string, { cls: RecordClass; names: string[] }>();
  for (const { name, cls } of await archiveNames(dir)) {
    const file = path.join(dir, name);
    const inode = await inodeOf(file);
    const known = files.get(inode) ?? { cls, names: [] };
    known.names.push(file);
    files.set(inode, known);
  }
  const freed: FreedFiles = { rows: 0, whole: true };
  for (const { cls, names } of files.values()) {
    if (free(names.map((file) => path.basename(file)))) continue;
    const [file] = names as [string];
    const temp = temporaryName(file);
    try {
      const rows = await pruneRecordArchive(cls, file, fate, () => fileWriter(temp));
      if (rows === 0) continue;
      const left = await pruneRecordArchive(cls, temp, fate, () => {
        throw new Error("a rewritten archive still holds what was taken out of it");
      });
      if (left !== 0) throw new Error("a rewritten archive could not be verified");
      await settle(temp);
      await rename(temp, file);
      // A restore may give the same inode several dated names. alignLatest
      // only repairs the stable alias, so replace every dated link here.
      for (const other of names.slice(1)) {
        if (path.basename(other) !== latestName(cls)) await nameAs(file, other);
      }
      freed.rows += rows;
      coreLog.info(`[archive] took ${rows} withdrawn record(s) out of ${file}`);
    } catch (err) {
      coreLog.error(`[archive] failed to take withdrawn records out of ${file}`, err);
      try {
        for (const name of [temp, ...names]) await rm(name, { force: true });
        coreLog.warn(`[archive] removed ${file}: it may hold withdrawn records`);
      } catch (left) {
        freed.whole = false;
        coreLog.error(`[archive] could not remove ${file}, which may hold withdrawn records`, left);
      }
    }
  }
  return freed;
}

/** The stable names follow the listed night. Dated history survives a change of authority. */
export async function alignLatest(
  dir: string,
  files: readonly { recordClass: RecordClass; fileName: string }[],
): Promise<void> {
  for (const cls of ARCHIVE_CLASSES) {
    const listed = files.find((f) => f.recordClass === cls);
    const latest = path.join(dir, latestName(cls));
    if (!listed) {
      await rm(latest, { force: true });
      continue;
    }
    const file = path.join(dir, listed.fileName);
    const same = await inodeOf(latest).then(
      async (inode) => inode === (await inodeOf(file)),
      () => false,
    );
    if (!same) await nameAs(file, latest);
  }
}

/** The files of the newest night that has one of every class, by class; undefined when none has. */
export async function newestNight(dir: string): Promise<Map<RecordClass, string> | undefined> {
  const nights = new Map<string, Map<RecordClass, string>>();
  for (const { name, cls, day } of await archiveNames(dir)) {
    if (day === undefined) continue;
    nights.set(day, (nights.get(day) ?? new Map()).set(cls, path.join(dir, name)));
  }
  const whole = [...nights].filter(([, files]) => files.size === ARCHIVE_CLASSES.length);
  return whole.sort(([a], [b]) => (a < b ? -1 : 1)).at(-1)?.[1];
}

/** Deletes the dated files of every night but the newest `keepNights`, all classes alike. */
export async function pruneOldNights(dir: string, keepNights: number): Promise<void> {
  if (keepNights === 0) return;
  const dated = (await archiveNames(dir)).filter((n) => n.day !== undefined);
  const kept = new Set([...new Set(dated.map((f) => f.day))].sort().slice(-keepNights));
  for (const { name, day } of dated) {
    if (!kept.has(day)) await rm(path.join(dir, name), { force: true });
  }
}
