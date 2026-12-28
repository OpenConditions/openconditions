import { createHash } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { appliedSchemaVersion, expectedSchemaVersion } from "@openconditions/core/server";
import type { Catalog } from "@openconditions/ingest-framework";
import type postgres from "postgres";
import { claimIngestWork } from "./claims.js";
import type { IngestPlan } from "./ingest-role.js";

const HANDOVER = "OPENCONDITIONS_INGEST_HANDOVER_MS";

export function handoverTimeoutMs(env = process.env): number {
  const raw = env[HANDOVER]?.trim();
  if (!raw) return 0;
  const ms = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(ms) || ms > 2_147_483_647) {
    throw new Error(`${HANDOVER} must be a non-negative integer up to 2147483647`);
  }
  return ms;
}

/**
 * Serialize startup for this exact work assignment. The first process holds
 * both locks until it is serving and has started its jobs. It then releases
 * admission, keeping ownership. One compatible replacement may now listen,
 * but cannot start work until the old claims session ends. The original
 * two-key primary/feed locks still reject every other overlap.
 */
export async function beginHandover(
  claims: postgres.Sql,
  plan: IngestPlan,
  catalog: Catalog,
  timeoutMs: number,
) {
  const expected = expectedSchemaVersion();
  const applied = await appliedSchemaVersion(claims);
  if (applied.state !== "applied" || applied.when !== expected.when) {
    throw new Error(
      `rolling ingest requires schema ${expected.tag}; stop ingest and migrate with ${HANDOVER}=0`,
    );
  }

  // PostgreSQL's bigint key space is separate from the two-key work claims.
  // Catalogue paths are local to the image or mount.
  const signature = JSON.stringify(
    ["openconditions-ingest-v1", expected, plan.role, plan.feeds.map((f) => f.id).sort(), catalog],
    (key, value) => (key === "file" ? undefined : value),
  );
  const key = (purpose: string) =>
    createHash("sha256").update(purpose).update(signature).digest().readBigInt64BE().toString();
  const admission = key("admission");
  const owner = key("owner");
  const take = async (id: string) => {
    const [row] = await claims<
      { held: boolean }[]
    >`SELECT pg_try_advisory_lock(${id}::bigint) AS held`;
    return row?.held;
  };
  if (!(await take(admission))) {
    throw new Error("another ingest process is starting or already waiting for handover");
  }
  const standby = !(await take(owner));
  if (!standby) await claimIngestWork(claims, plan);

  return {
    standby,
    async wait(signal: AbortSignal) {
      const deadline = performance.now() + timeoutMs;
      while (!signal.aborted) {
        if (await take(owner)) {
          await claimIngestWork(claims, plan);
          return;
        }
        const remaining = deadline - performance.now();
        if (remaining <= 0) throw new Error(`ingest handover timed out after ${timeoutMs} ms`);
        await sleep(Math.min(250, remaining), undefined, { signal });
      }
    },
    async ready() {
      await claims`SELECT pg_advisory_unlock(${admission}::bigint)`;
    },
  };
}
