import { coreLog } from "@openconditions/core/server";
import { requireCredential } from "@openconditions/ingest-framework";
import postgres from "postgres";
import { ingestPoolOptions } from "./db-pools.js";
import type { RollingSession } from "./handover.js";

/** The validated connection string (used both for the app pool and, by
 * runMigrations, for its own short-lived migration connection). Read from
 * `DATABASE_URL`, else the file `DATABASE_URL_FILE` names. */
export const DATABASE_URL: string = requireCredential(process.env, "DATABASE_URL");

export function openIngestDatabase(session?: RollingSession) {
  const poolOptions = ingestPoolOptions(process.env);
  if (session) {
    for (const pool of [poolOptions.writer, poolOptions.api, poolOptions.maintenance]) {
      const connection = pool?.connection;
      if (!connection) continue;
      // At most 63 bytes, including the longest pool name (maintenance).
      connection.application_name = `${connection.application_name}:${session.group}:${session.processId}`;
      connection.client_connection_check_interval = 1000;
    }
  }

  /**
   * The pipeline's postgres-js client: feed polls, the binding drain and the
   * segment-speed and fusion refreshes share this pool. Its timeouts are
   * startup parameters, as the database and role may be shared with another
   * application. A poll statement has taken up to 90 s and a poll's write phase
   * two minutes; past five minutes a statement is stuck. A poll waits a minute
   * for a lock (another source's publication linking the same kind) and then
   * fails, to be retried on its next tick, rather than holding a connection
   * for as long as that publication runs.
   */
  const sql = postgres(DATABASE_URL, poolOptions.writer);

  /**
   * The HTTP API's own pool (undefined in the `feeds` role, which serves `/status`
   * only). A large poll's transaction can hold a lock other polls queue behind,
   * each holding a pipeline connection while it waits; reads served from that
   * pool then waited with them. A read, or an on-demand cell's write, that waits
   * seconds for a lock is better failed than holding one of the API's few
   * connections.
   */
  const apiSql: postgres.Sql | undefined = poolOptions.api
    ? postgres(DATABASE_URL, poolOptions.api)
    : undefined;

  /**
   * The scheduled maintenance's pool: partitions, rollups, the sweep, raw
   * eviction, poll-history pruning, baselines, the archive and the segment
   * spine. Its statements may run long (a daily rollup, a region's segment
   * build), but none waits more than seconds for a lock: partition DDL queued
   * behind a long publication would stall every write behind it. A job that
   * meets a held lock tries again on its next run.
   */
  const maintenanceSql = postgres(DATABASE_URL, poolOptions.maintenance);

  poolOptions.claims.onclose = () => {
    // Reconnecting would silently run jobs without their session locks.
    coreLog.error("[ingest] claims connection lost; stopping ingest");
    process.exit(1);
  };

  /**
   * The one connection that holds the process's claims (`claimIngestWork`)
   * for its life: it never idles out and never reaches a lifetime, as either
   * would end the session and its advisory locks with it.
   */
  const claimsSql = postgres(DATABASE_URL, poolOptions.claims);
  return { sql, apiSql, maintenanceSql, claimsSql };
}
