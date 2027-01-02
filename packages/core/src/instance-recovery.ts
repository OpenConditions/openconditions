import { setTimeout as sleep } from "node:timers/promises";
import type postgres from "postgres";
import type { RecoveryOrigin } from "./db/configuration-schema.js";

type Sql = postgres.Sql | postgres.TransactionSql;

/** An installation that was restored, as far as its services have to know. */
export interface InstanceRecovery {
  /** `setup`: from an export of what was decided. `database`: from a backup, with its data. */
  origin: RecoveryOrigin;
  /** Of when what it was restored from is: whatever was decided later is missing. */
  exportedAt: Date;
  exportedRevision: number;
  restoredAt: Date;
  /** Since when it works again; null while it is held. */
  resumedAt: Date | null;
}

/** The recovery of this installation; undefined for one that was never restored. */
export async function readRecovery(sql: Sql): Promise<InstanceRecovery | undefined> {
  const [row] = await sql<
    {
      origin: RecoveryOrigin;
      exported_at: Date;
      exported_revision: string;
      restored_at: Date;
      resumed_at: Date | null;
    }[]
  >`
    SELECT origin, exported_at, exported_revision, restored_at, resumed_at
      FROM conditions.instance_recovery`;
  return (
    row && {
      origin: row.origin,
      exportedAt: row.exported_at,
      exportedRevision: Number(row.exported_revision),
      restoredAt: row.restored_at,
      resumedAt: row.resumed_at,
    }
  );
}

/**
 * Whether the instance was restored and may not work yet. The database tells
 * it by itself, also where nobody noted the restore: a dump that lies in another
 * database than the one the instance was sealed in is held until it is resumed.
 */
export async function isInstanceHeld(sql: Sql): Promise<boolean> {
  const [row] = await sql<{ held: boolean }[]>`SELECT conditions.instance_is_held() AS held`;
  return row?.held === true;
}

/**
 * Holds an instance whose database was restored from a backup, as the host's own
 * restore does, and returns what its operator has to do; undefined for a
 * database no instance is sealed in. One that is held already stays so since the
 * earlier of the two times. Only the owner of the schema may.
 */
export async function holdRestored(
  sql: Sql,
  { backup, takenAt }: { backup?: string; takenAt?: Date } = {},
): Promise<string | undefined> {
  const [row] = await sql<{ notice: string | null }[]>`
    SELECT conditions.after_restore(${backup ?? null}::text, ${takenAt ?? null}::timestamptz) AS notice`;
  return row?.notice ?? undefined;
}

/**
 * Has a held instance work again, in the database it lies in now; false where
 * nothing is held. Whoever calls it has its operator's word that whatever was decided
 * since is in.
 */
export async function releaseHold(tx: postgres.TransactionSql): Promise<boolean> {
  const resumed = await tx`
    UPDATE conditions.instance_recovery SET resumed_at = clock_timestamp()
     WHERE resumed_at IS NULL`;
  await tx`
    UPDATE conditions.instance_identity i
       SET database_oid = here.oid, system_identifier = here.cluster
      FROM conditions.this_database() here`;
  return resumed.count === 1;
}

/**
 * The start of a service beside the ingest service: waits, as long as it takes,
 * while a restored installation is held, so that it serves and accepts nothing
 * before its operator said that every later denial is in. Returns at once anywhere else.
 */
export async function waitForRecovery(
  sql: postgres.Sql,
  options: { onWait?: () => void; pollMs?: number } = {},
): Promise<void> {
  let told = false;
  while (await isInstanceHeld(sql)) {
    if (!told) options.onWait?.();
    told = true;
    await sleep(options.pollMs ?? 2_000);
  }
}
