import { coreLog } from "@openconditions/core/server";
import {
  type CatalogFeed,
  type DispatchGate,
  FRAMEWORK_VERSION,
  guardedFetch,
  guardOptionsFromEnv,
} from "@openconditions/ingest-framework";
import type postgres from "postgres";
import { workGate } from "./dispatch.js";
import type { WorkAuthority } from "./lease.js";
import {
  type Admission,
  admitAuxiliaryIn,
  admitWorkIn,
  closeSuperseded,
  guardEffects,
  NOTHING_PUBLISHED,
  WorkSuperseded,
} from "./permit.js";

/** What a job outside the polls works with once it is admitted. */
export interface JobWork {
  /** The guarded fetch, each request of it checked and reserved like a poll's. */
  fetch: typeof fetch;
  gate: DispatchGate;
  signal: AbortSignal;
  /** Runs `write` in one transaction that commits only while the job has its authority. */
  commit: <T>(write: (tx: postgres.TransactionSql) => Promise<T>) => Promise<T>;
}

/** A job that asks a publisher for something outside the polls. */
export type Job =
  | {
      /** The publisher's own baselines of a feed, which the primary refreshes whoever polls it. */
      feed: CatalogFeed;
    }
  | {
      /** A job of the service itself, of no reviewed source. */
      name: `@${string}`;
    };

export interface JobDeps {
  sql: postgres.Sql;
  authority: WorkAuthority;
  /** The transport beneath the egress guard: undici's fetch, whose sockets the guard pins. */
  fetch: typeof fetch;
}

/**
 * Runs a job under a permit of its own, as a poll runs: admitted once at a
 * time, each request checked when it is sent, each write when it commits, and
 * closed once. Undefined when it was not admitted or lost its authority.
 */
export async function runJob<T>(
  { sql, authority, fetch: transport }: JobDeps,
  job: Job,
  run: (work: JobWork) => Promise<T>,
): Promise<T | undefined> {
  const name = "feed" in job ? `${job.feed.id} baseline` : job.name;
  if (!authority.assured) return undefined;
  const at = new Date().toISOString();
  const options = { build: FRAMEWORK_VERSION };
  const admission = (await sql.begin((tx) =>
    "feed" in job
      ? admitWorkIn(
          tx,
          authority.owner,
          { feed: job.feed, purpose: "baseline", scope: "baseline", at },
          options,
        )
      : admitAuxiliaryIn(tx, authority.owner, { name: job.name, at }, options),
  )) as Admission;
  if ("refused" in admission) {
    coreLog.warn(`[ingest] ${name}: not started (${admission.refused.reason})`);
    return undefined;
  }
  const { permit } = admission;
  const started = Date.now();
  const { gate, drained } = workGate(sql, authority, permit);
  const guarded = guardedFetch(transport, {
    ...guardOptionsFromEnv(),
    dispatch: gate,
  });
  const { signal } = authority;
  const work: JobWork = {
    gate,
    signal,
    fetch: ((input, init) =>
      guarded(input, {
        ...init,
        signal: init?.signal ? AbortSignal.any([init.signal, signal]) : signal,
      })) as typeof fetch,
    commit: <R>(write: (tx: postgres.TransactionSql) => Promise<R>) =>
      sql.begin(async (tx) => {
        const written = await write(tx);
        await guardEffects(tx, permit);
        return written;
      }) as Promise<R>,
  };
  const close = (outcome: "changed" | "failed", error: string | null) =>
    sql.begin((tx) =>
      guardEffects(tx, permit, {
        ...NOTHING_PUBLISHED,
        outcome,
        error,
        durationMs: Date.now() - started,
      }),
    );
  try {
    const result = await run(work);
    await close("changed", null);
    return result;
  } catch (err) {
    if (err instanceof WorkSuperseded || signal.aborted) {
      coreLog.warn(`[ingest] ${name}: superseded`);
      await closeSuperseded(sql, permit);
      return undefined;
    }
    const error = err instanceof Error ? err.message : String(err);
    await close("failed", error.slice(0, 1_000)).catch(() => closeSuperseded(sql, permit));
    throw err;
  } finally {
    await drained();
  }
}
