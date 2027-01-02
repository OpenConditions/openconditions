import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  coreLog,
  holdRestored,
  INGEST_ROLES,
  type IngestRole,
  isInstanceHeld,
  readRecovery,
} from "@openconditions/core/server";
import { type InstanceRevision, readInstanceRevision } from "@openconditions/storage";
import type postgres from "postgres";
import { z } from "zod";
import { LEASE_TIMING, readProcessHolders, rolesKnown } from "../authority/lease.js";

/**
 * How far the database had got, kept on each process's own volume, which no
 * backup of the database takes back with it. A database that lacks what its
 * mark has seen committed went back: it was restored, or its server was. Whatever was
 * denied, revoked or erased in between is missing from it, so the instance is held
 * before anything is asked or served. A dump that was restored into another database tells
 * that by itself; this is for one that came back in place.
 */

const markSchema = z.object({
  instance: z.string(),
  revision: z.int().nonnegative(),
  incarnation: z.int().nonnegative(),
  /** Until when the lease ran then, by the database's clock: it only ever grows. */
  leasedUntil: z.iso.datetime(),
});
type Mark = z.infer<typeof markSchema>;

/**
 * A mark is moved on this often, and with every decision and erasure: a database that
 * went back by less, and lacks none of those, passes for the one it was.
 */
const NOTE_EVERY_MS = 60_000;

const markPath = (env: NodeJS.ProcessEnv, role: IngestRole) =>
  join(env["OPENCONDITIONS_STATE_DIR"] || "/data", `database-mark-${role}.json`);

/** What is marked here for a role; undefined without a mark, or with one nobody can read. */
async function readMark(env: NodeJS.ProcessEnv, role: IngestRole): Promise<Mark | undefined> {
  try {
    return markSchema.parse(JSON.parse(await readFile(markPath(env, role), "utf8")));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      coreLog.warn(`[ingest] the mark at ${markPath(env, role)} cannot be read:`, err);
    }
    return undefined;
  }
}

/** What a database that was restored without a word of it says of that; undefined for any other. */
export interface UnnotedRestore {
  /** The last sign of a process in it, which is about when the backup was taken. */
  takenAt?: Date;
}

/**
 * Whether the database was restored, and nobody noted it. It is looked at
 * before this process takes a role, which would overwrite the last sign of the earlier one.
 */
export async function unnotedRestore(
  sql: postgres.Sql,
  instanceId: string,
  env: NodeJS.ProcessEnv,
): Promise<UnnotedRestore | undefined> {
  // The marks first: what moves on meanwhile makes the database no older than they are.
  const marks = new Map<IngestRole, Mark>();
  for (const role of INGEST_ROLES) {
    const mark = await readMark(env, role);
    if (mark?.instance === instanceId) marks.set(role, mark);
  }
  if (!(await rolesKnown(sql))) return undefined;
  const recovery = await readRecovery(sql);
  if (recovery?.resumedAt === null) return undefined;
  const { revision } = await readInstanceRevision(sql);
  const holders = await readProcessHolders(sql);
  const isAhead = ([role, mark]: [IngestRole, Mark]) => {
    const holder = holders.get(role);
    const until = new Date(mark.leasedUntil);
    // Its operator has had it go on since: they answered for what this remembers.
    if (recovery?.resumedAt != null && recovery.resumedAt > until) return false;
    return (
      mark.revision > revision ||
      holder === undefined ||
      holder.incarnation < mark.incarnation ||
      (holder.incarnation === mark.incarnation && holder.expiresAt < until)
    );
  };
  if (![...marks].some(isAhead) && !(await isInstanceHeld(sql))) return undefined;
  const signs = [...holders.values()].map(
    ({ expiresAt }) => expiresAt.getTime() - LEASE_TIMING.durationMs,
  );
  return signs.length > 0 ? { takenAt: new Date(Math.max(...signs)) } : {};
}

/** Holds an instance whose database was restored without a word of it, and says what to do. */
export async function holdUnnoted(sql: postgres.Sql, found: UnnotedRestore): Promise<void> {
  const notice = await holdRestored(sql, found);
  if (notice !== undefined) coreLog.error(`[ingest] the database went back in time. ${notice}`);
}

/** Moves the mark of a role on; called by each renewal of its lease with the revision that read. */
export function databaseMarker(
  sql: postgres.Sql,
  { role, instanceId, env }: { role: IngestRole; instanceId: string; env: NodeJS.ProcessEnv },
): (now: InstanceRevision) => void {
  let due = 0;
  let marked: number | undefined;
  /** One after the other: they write to the same file. */
  let noting: Promise<void> = Promise.resolve();
  let failing = false;
  const note = async () => {
    const { revision } = await readInstanceRevision(sql);
    const holder = (await readProcessHolders(sql)).get(role);
    if (holder === undefined) return;
    const mark: Mark = {
      instance: instanceId,
      revision,
      incarnation: holder.incarnation,
      leasedUntil: holder.expiresAt.toISOString(),
    };
    const path = markPath(env, role);
    await mkdir(join(path, ".."), { recursive: true });
    await writeFile(`${path}.next`, JSON.stringify(mark), { mode: 0o600 });
    await rename(`${path}.next`, path);
  };
  return ({ revision }) => {
    if (revision === marked && performance.now() < due) return;
    marked = revision;
    due = performance.now() + NOTE_EVERY_MS;
    noting = noting.then(note).then(
      () => {
        failing = false;
      },
      (err: unknown) => {
        if (!failing) {
          coreLog.warn(
            "[ingest] no mark of the database could be kept: one that is rolled back in place is not noticed here:",
            err,
          );
        }
        failing = true;
      },
    );
  };
}
