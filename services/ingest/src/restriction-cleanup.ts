import { coreLog, type IngestRole } from "@openconditions/core/server";
import type { Registry } from "@openconditions/model";
import { reconcileFederation, refreshOutdatedFusions } from "@openconditions/storage";
import type postgres from "postgres";
import type { WorkAuthority } from "./authority/lease.js";
import { underRole } from "./authority/role-sql.js";
import { startFederationReconcile } from "./federation-reconcile.js";
import { startFusedRefresh } from "./fused-refresh.js";
import { archiveDir, pruneWithdrawnArchives } from "./pipeline/archive-build.js";
import { rawArchiveOptionsFromEnv } from "./raw/archive.js";
import { purgeForbiddenRaw } from "./raw/purge.js";
import type { BackgroundJob } from "./shutdown.js";

export interface CleanupDeps {
  sql: postgres.Sql;
  maintenanceSql: postgres.Sql;
  /** The role it is done under; nothing is stored once that is lost. */
  authority: WorkAuthority;
  role: IngestRole;
  registry: Registry;
  instanceId: string;
  /** Takes each job over, so shutdown stops and waits for it. */
  background: (job: BackgroundJob) => void;
}

/**
 * What a change of a source's policy leaves to do, in the background. Reads go by
 * the policy as soon as it is committed, so nothing withheld goes out meanwhile:
 * the outbox leaves out a withheld source's earlier changes until the deletes
 * peers are owed are journalled, and the read-time check on `fused_sources`
 * withholds a public fused reading it contributed to until that is refreshed.
 * Kept archive files lose its records, and each role's volume the raw files that
 * may be kept no longer.
 */
export function cleanUpAfterPolicyChange(deps: CleanupDeps): void {
  const { authority, role, registry, instanceId } = deps;
  const sql = underRole(deps.sql, authority);
  const maintenanceSql = underRole(deps.maintenanceSql, authority);
  deps.background(
    once("raw purge", () =>
      purgeForbiddenRaw(maintenanceSql, {
        dir: rawArchiveOptionsFromEnv().dir,
        role,
        now: new Date(),
      }),
    ),
  );
  if (role !== "primary") return;
  deps.background(
    once("archive quarantine", () =>
      pruneWithdrawnArchives(maintenanceSql, archiveDir(), new Date().toISOString()),
    ),
  );
  deps.background(startFederationReconcile((opts) => reconcileFederation(sql, opts)));
  deps.background(
    startFusedRefresh((opts) =>
      refreshOutdatedFusions(sql, {
        registry,
        instanceId,
        now: () => new Date().toISOString(),
        ...opts,
      }),
    ),
  );
}

/** A short job that runs to its end; a failure is logged and left to the scheduled run of the same work. */
function once(name: string, run: () => Promise<unknown>): BackgroundJob {
  const done = run().then(
    () => undefined,
    (err: unknown) => coreLog.error(`[ingest] ${name} failed:`, err),
  );
  return { stop: () => {}, done };
}
