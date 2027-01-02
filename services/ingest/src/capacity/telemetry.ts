import { readFile } from "node:fs/promises";
import type postgres from "postgres";

type Sql = postgres.Sql | postgres.TransactionSql;

/** Linux cgroup v2 covers the parent, children and transient buffers. No substitution of heap size. */
export async function counters() {
  const read = async (name: string) =>
    readFile(`/sys/fs/cgroup/${name}`, "utf8").catch(() => undefined);
  const [cpu, peak] = await Promise.all([read("cpu.stat"), read("memory.peak")]);
  const us = Number(cpu?.match(/^usage_usec (\d+)$/m)?.[1]);
  const bytes = Number(peak);
  return {
    ...(Number.isSafeInteger(us) ? { us } : {}),
    ...(Number.isSafeInteger(bytes) && bytes > 0 ? { peakMemoryBytes: bytes } : {}),
  };
}

/** A missing frontier after a day of samples means closure never started. */
export async function databaseLoad(sql: Sql) {
  const [row] = await sql<{ bytes: string; reserved: string; lag: number | null }[]>`
    SELECT pg_database_size(current_database()) AS bytes,
      (SELECT COALESCE(sum(bytes),0) FROM conditions.storage_reservation WHERE volume='database') AS reserved,
      COALESCE((SELECT EXTRACT(epoch FROM clock_timestamp()-finalized_before)::float8
          FROM conditions.observation_rollup_progress WHERE period='hourly'),
        (SELECT EXTRACT(epoch FROM clock_timestamp()-phenomenon_start)::float8
             FROM conditions.observation WHERE retention_days=1 AND phenomenon_start<now()-interval '1 day' LIMIT 1)) AS lag`;
  if (!row) throw new Error("storage telemetry missing");
  return {
    databaseBytes: Number(row.bytes),
    reservedBytes: Number(row.reserved),
    ...(row.lag === null ? {} : { rollupLagSec: Math.max(0, Math.floor(row.lag)) }),
  };
}
