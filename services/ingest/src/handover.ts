import { createHash, randomBytes } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { appliedSchemaVersion, expectedSchemaVersion } from "@openconditions/core/server";
import type postgres from "postgres";
import type { AcquisitionPlan } from "./acquisition/plan.js";
import { claimIngestWork, IngestClaimConflict } from "./claims.js";
import type { IngestRole } from "./ingest-role.js";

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

/** What a process claims: its role, and the feeds it may come to poll. */
export interface WorkAssignment {
  role: IngestRole;
  feeds: readonly { id: string }[];
}

/** Tag rolling pools by assignment and process. A killed client's SQL can
 * still be running after PostgreSQL releases its separate claims session. */
export function rollingSession(plan: WorkAssignment) {
  const group =
    plan.role === "primary"
      ? "primary"
      : createHash("sha256")
          .update(JSON.stringify(plan.feeds.map((f) => f.id).sort()))
          .digest("hex")
          .slice(0, 16);
  return { group, processId: randomBytes(6).toString("hex") };
}

export type RollingSession = ReturnType<typeof rollingSession>;

/** A URL or connection proxy can override postgres.js startup parameters. */
export async function verifyRollingSession(sql: postgres.Sql, session: RollingSession) {
  const [row] = await sql<{ application_name: string }[]>`
    SELECT application_name FROM pg_stat_activity WHERE pid = pg_backend_pid()`;
  if (
    row?.application_name !== `openconditions-ingest-writer:${session.group}:${session.processId}`
  ) {
    throw new Error(
      "rolling ingest requires a direct database connection without an application_name override",
    );
  }
}

async function previousSessionsEnded(sql: postgres.Sql, session: RollingSession) {
  const rows = await sql`
    SELECT 1 FROM pg_stat_activity
    WHERE datname = current_database() AND application_name LIKE 'openconditions-ingest-%'
      AND split_part(application_name, ':', 2) = ${session.group}
      AND split_part(application_name, ':', 3) <> ${session.processId}
    LIMIT 1`;
  return rows.length === 0;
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
  work: WorkAssignment,
  { catalog, authority }: Pick<AcquisitionPlan, "catalog" | "authority">,
  timeoutMs: number,
  session: RollingSession,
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
    [
      "openconditions-ingest-v2",
      expected,
      work.role,
      work.feeds.map((f) => f.id).sort(),
      authority,
      catalog,
    ],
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
  async function acquire(signal?: AbortSignal) {
    const deadline = performance.now() + timeoutMs;
    let ownsMarker = !standby;
    let claimed = false;
    while (!signal?.aborted) {
      // Session teardown can release the marker before the last work lock.
      // Keep admission while retrying only genuine lock conflicts.
      ownsMarker ||= (await take(owner)) === true;
      if (ownsMarker && !claimed) {
        try {
          await claimIngestWork(claims, work);
          claimed = true;
        } catch (error) {
          if (!(error instanceof IngestClaimConflict)) throw error;
          if (!standby) {
            throw new Error(
              "ingest work already claimed with a different catalogue, feed selection, review, assignment or handover setting; use a stop-first deployment",
            );
          }
        }
      }
      if (claimed && (await previousSessionsEnded(claims, session))) return;
      const remaining = deadline - performance.now();
      if (remaining <= 0) throw new Error(`ingest handover timed out after ${timeoutMs} ms`);
      await sleep(Math.min(250, remaining), undefined, { signal });
    }
  }

  if (!standby) await acquire();
  return {
    standby,
    wait: acquire,
    async ready() {
      await claims`SELECT pg_advisory_unlock(${admission}::bigint)`;
    },
  };
}
