import { setImmediate } from "node:timers/promises";
import type { ObservationRevision, RecordDraft } from "@openconditions/ingest-framework";
import type postgres from "postgres";
import { permitHolds, type WorkPermit, WorkSuperseded } from "../authority/permit.js";
import { spentBy } from "../authority/spent.js";
import { NoRoom } from "./reservations.js";

interface Candidates {
  features?: readonly RecordDraft[];
  offers?: readonly RecordDraft[];
  observations?: readonly RecordDraft[];
  observationRevisions?: readonly ObservationRevision[];
  situations?: readonly RecordDraft[];
}

/** Price decoded rows before taking the source lock or pinning a claim.
 * One small document can supply many records or retire a whole generation.
 * Count components and effects separately, as their projections are rows too. */
export async function reservePublication(
  sql: postgres.Sql,
  permit: WorkPermit,
  output: Candidates,
) {
  const storage = spentBy(permit).storage;
  if (!storage) return;
  const [previous] = await sql<{ last_row_count: number | null }[]>`
    SELECT last_row_count FROM conditions.source_status WHERE source=${permit.sourceId}`;
  let overlap = (previous?.last_row_count ?? 0) * 1024;
  let decoded = 0;
  let seen = 0;
  for (const revision of output.observationRevisions ?? []) {
    decoded += Buffer.byteLength(JSON.stringify(revision));
    overlap += 1024;
    if (++seen % 1000 === 0) await setImmediate();
  }
  for (const rows of [output.features, output.offers, output.observations, output.situations]) {
    for (const row of rows ?? []) {
      decoded += Buffer.byteLength(JSON.stringify(row));
      overlap += 1024;
      for (const children of [row["components"], row["effects"]]) {
        if (Array.isArray(children)) overlap += children.length * 1024;
      }
      if (++seen % 1000 === 0) await setImmediate();
    }
  }
  await storage.prepare(decoded, overlap);
}

/** Check the permit without locking out a withdrawal. The WAL counter also
 * includes concurrent writers, so only use it to raise the space needed. */
export async function batchExcess(
  tx: postgres.TransactionSql,
  permit: WorkPermit,
  bytes: number,
  walBytes: number,
) {
  const [row] = await tx<{ allowed: boolean; wal: string }[]>`
    SELECT ${permitHolds(tx, permit)} AS allowed,
      pg_wal_lsn_diff(pg_current_wal_insert_lsn(),${spentBy(permit).walFrom}::pg_lsn)::bigint AS wal`;
  if (!row?.allowed) throw new WorkSuperseded(permit, "publication stopped before the next write");
  const wal = Number(row.wal);
  if (!Number.isSafeInteger(wal) || wal < 0)
    throw new NoRoom("unmeasured", "held: WAL measurement unavailable");
  return Math.max(0, wal + 2 * bytes - walBytes);
}
