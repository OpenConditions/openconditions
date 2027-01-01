import { readFile } from "node:fs/promises";
import type postgres from "postgres";
import type { Qualification, TrialSample } from "./sizing.js";

type Sql = postgres.Sql | postgres.TransactionSql;

export const QUALIFICATION_DAYS = 7;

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

/** A bounded row per source, independent of poll history pruning. */
export async function qualifications(sql: Sql, ids: readonly string[]) {
  const rows = await sql<
    (Omit<Qualification, "sample" | "evidence"> & {
      source_id: string;
      sample: TrialSample | null;
      prior_sample: TrialSample | null;
    })[]
  >`
    SELECT q.source_id,q.execution,q.schedule,q.generation,q.epoch,q.role,q.sample,q.prior_sample,
           CASE WHEN q.measured_at BETWEEN clock_timestamp()-make_interval(days=>${QUALIFICATION_DAYS}) AND clock_timestamp()
               THEN 'qualified'
             WHEN a.outcome='running' AND EXISTS (
               SELECT 1 FROM conditions.ingest_role_lease l WHERE l.role=a.role
               AND l.incarnation=a.incarnation AND l.released_at IS NULL AND l.expires_at>clock_timestamp())
               THEN 'running' ELSE 'failed' END AS state
      FROM conditions.storage_qualification q
      LEFT JOIN conditions.source_poll_attempt a ON a.id=q.attempt_id
     WHERE q.source_id=ANY(${[...ids]}::text[])`;
  return new Map(
    rows.map(({ source_id, sample, prior_sample, ...row }): [string, Qualification] => {
      const last = sample ?? prior_sample;
      const standing =
        row.state === "qualified" && sample ? { sample } : last ? { evidence: last } : {};
      return [source_id, { ...row, ...standing }];
    }),
  );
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
