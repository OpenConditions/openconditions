import { setTimeout as sleep } from "node:timers/promises";
import type postgres from "postgres";

type Sql = postgres.Sql | postgres.TransactionSql;

/** An installation that came from a setup export, as far as its services have to know. */
export interface InstanceRecovery {
  exportedAt: Date;
  exportedRevision: number;
  restoredAt: Date;
  /** Since when it works again; null while it is held. */
  resumedAt: Date | null;
}

/** The recovery of this installation; undefined for one that was never restored. */
export async function readRecovery(sql: Sql): Promise<InstanceRecovery | undefined> {
  const [row] = await sql<
    { exported_at: Date; exported_revision: string; restored_at: Date; resumed_at: Date | null }[]
  >`
    SELECT exported_at, exported_revision, restored_at, resumed_at
      FROM conditions.instance_recovery`;
  return (
    row && {
      exportedAt: row.exported_at,
      exportedRevision: Number(row.exported_revision),
      restoredAt: row.restored_at,
      resumedAt: row.resumed_at,
    }
  );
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
  for (;;) {
    const recovery = await readRecovery(sql);
    if (recovery === undefined || recovery.resumedAt !== null) return;
    if (!told) options.onWait?.();
    told = true;
    await sleep(options.pollMs ?? 2_000);
  }
}
