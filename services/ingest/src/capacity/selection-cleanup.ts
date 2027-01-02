import { setTimeout as sleep } from "node:timers/promises";
import { coreLog } from "@openconditions/core/server";
import type { CatalogFeed } from "@openconditions/ingest-framework";
import type { Registry } from "@openconditions/model";
import { type LeftOutRecords, openSourcePublication, removeLeftOut } from "@openconditions/storage";
import type postgres from "postgres";
import type { AcquisitionPlan } from "../acquisition/plan.js";
import { leftOutOf, withoutComponents } from "../pipeline/narrow.js";
import type { BackgroundJob } from "../shutdown.js";

type Pending = Omit<LeftOutRecords, "properties"> & { properties: string[] };

/**
 * Called with approvals held, in the transaction changing the selection. Keep
 * the actual properties to remove even if a later release no longer names them.
 * A new selection can add more removals. Only the worker can clear them.
 */
export async function queueRemoval(
  tx: postgres.TransactionSql,
  feed: CatalogFeed,
): Promise<boolean> {
  const left = leftOutOf(feed);
  if (!left) return false;
  const [row] = await tx<{ pending_removal: Pending | null }[]>`
    SELECT pending_removal FROM conditions.source s
     WHERE id = ${feed.id}
       AND (pending_removal IS NOT NULL
            OR EXISTS (SELECT 1 FROM conditions.observation_latest WHERE source_id = s.id)
            OR EXISTS (SELECT 1 FROM conditions.feature WHERE source_id = s.id)
            OR EXISTS (SELECT 1 FROM conditions.situation WHERE source_id = s.id))
       FOR UPDATE`;
  if (!row) return false;
  const prior = row.pending_removal;
  const pending: Pending = {
    properties: [...new Set([...(prior?.properties ?? []), ...left.properties])].sort(),
    components: left.components || prior?.components === true,
    situations: left.situations || prior?.situations === true,
    history: left.history || prior?.history === true,
  };
  await tx`UPDATE conditions.source SET pending_removal = ${tx.json(pending)} WHERE id = ${feed.id}`;
  return true;
}

type Outcome = "complete" | "superseded" | "retry";

/**
 * A new primary or a new decision resumes the removals still owed, including
 * those of a selection already widened. A source without approval waits for
 * reapproval. A failed batch is retried without holding up other sources.
 */
export async function removeUnselected(
  sql: postgres.Sql,
  plan: Pick<AcquisitionPlan, "approvals">,
  deps: { registry: Registry; instanceId: string; now: () => string; signal?: AbortSignal },
): Promise<Outcome> {
  let outcome: Outcome = "complete";
  let rows: { id: string; pending_removal: Pending }[];
  try {
    rows = await sql<typeof rows>`
      SELECT id, pending_removal FROM conditions.source
       WHERE pending_removal IS NOT NULL ORDER BY id`;
  } catch (err) {
    coreLog.error("[ingest] could not read pending removals:", err);
    return "retry";
  }
  for (const { id, pending_removal: pending } of rows) {
    if (deps.signal?.aborted) return "superseded";
    const approval = plan.approvals.get(id);
    if (!approval?.review || approval.execution === null) {
      if (outcome !== "retry") outcome = "superseded";
      continue;
    }
    const { epoch, generation, review, execution } = approval;
    // The publication lock serializes workers. The approval lock excludes a
    // decision until the batch (or its acknowledgement) has committed.
    const stands = async (tx: postgres.TransactionSql) => {
      const current = await tx`
        SELECT 1 FROM conditions.source_approval p JOIN conditions.source s ON s.id = p.source_id
         WHERE p.source_id = ${id} AND p.epoch = ${epoch} AND p.generation = ${generation}
           AND p.review = ${review} AND p.execution = ${execution}
           AND s.pending_removal = ${tx.json(pending)}
           FOR SHARE OF p`;
      return current.length > 0 && !deps.signal?.aborted;
    };
    try {
      const left = { ...pending, properties: new Set(pending.properties) };
      const { complete, removed } = await removeLeftOut(sql, id, left, {
        ...deps,
        strip: (feature) => withoutComponents(feature, left),
        stands,
      });
      const acknowledged =
        complete &&
        (await sql.begin(async (tx) => {
          await openSourcePublication(tx, [id]);
          if (!(await stands(tx))) return false;
          await tx`UPDATE conditions.source SET pending_removal = NULL WHERE id = ${id}`;
          return true;
        }));
      if (!acknowledged && outcome !== "retry") outcome = "superseded";
      const parts = Object.entries(removed).filter(([, n]) => n > 0);
      if (parts.length > 0) {
        coreLog.info(
          `[ingest] ${id}: removed what is not selected (${parts
            .map(([what, n]) => `${n} ${what}`)
            .join(", ")})`,
        );
      }
    } catch (err) {
      outcome = "retry";
      coreLog.error(`[ingest] ${id}: could not remove what is not selected:`, err);
    }
  }
  return outcome;
}

const RETRY_MS = 5 * 60_000;

/** The next adoption takes over from a superseded job. */
export function startSelectionCleanup(
  sql: postgres.Sql,
  plan: Pick<AcquisitionPlan, "approvals">,
  deps: Omit<Parameters<typeof removeUnselected>[2], "signal">,
): BackgroundJob {
  const stopped = new AbortController();
  const { signal } = stopped;
  const run = async () => {
    while (
      !signal.aborted &&
      (await removeUnselected(sql, plan, { ...deps, signal })) === "retry"
    ) {
      await sleep(RETRY_MS, undefined, { signal, ref: false }).catch(() => {});
    }
  };
  return { stop: () => stopped.abort(), done: run() };
}
