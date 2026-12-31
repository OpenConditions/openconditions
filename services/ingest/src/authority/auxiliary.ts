import { coreLog } from "@openconditions/core/server";
import {
  type CatalogFeed,
  type DispatchGate,
  FRAMEWORK_VERSION,
  guardedFetch,
  guardOptionsFromEnv,
  type ProviderAccounts,
} from "@openconditions/ingest-framework";
import type postgres from "postgres";
import { acquisitionBudget } from "../pipeline/acquisition-budget.js";
import { workGate } from "./dispatch.js";
import type { WorkAuthority } from "./lease.js";
import {
  type Admission,
  admitAuxiliaryIn,
  admitOperatorIn,
  admitWorkIn,
  closeSuperseded,
  guardEffects,
  NOTHING_PUBLISHED,
  WorkSuperseded,
} from "./permit.js";
import { storedAccounts } from "./provider-account.js";

/** What a job outside the polls works with once it is admitted. */
export interface JobWork {
  /** The guarded fetch, each request of it checked and reserved like a poll's. */
  fetch: typeof fetch;
  gate: DispatchGate;
  signal: AbortSignal;
  /** The accounts of publishers with a budget, the same ones the polls spend from. */
  accounts: ProviderAccounts;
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
    }
  | {
      /** A command an operator runs, and the feed it asks for something. */
      command: string;
      feed: CatalogFeed;
    };

export interface JobDeps {
  sql: postgres.Sql;
  authority: WorkAuthority;
  /** The transport beneath the egress guard: undici's fetch, whose sockets the guard pins. */
  fetch: typeof fetch;
}

/** A job that was not admitted, or lost its authority: it changed nothing. */
export class JobRefused extends Error {}

/**
 * Runs a job under a permit of its own, as a poll runs: admitted once at a
 * time, each request checked when it is sent, each write when it commits, and
 * closed once. A command keeps to the rate and the limits of its feed. Undefined
 * when it was not admitted or lost its authority.
 */
export async function runJob<T>(
  { sql, authority, fetch: transport }: JobDeps,
  job: Job,
  run: (work: JobWork) => Promise<T>,
): Promise<T | undefined> {
  const name =
    "command" in job
      ? `${job.feed.id} ${job.command}`
      : "feed" in job
        ? `${job.feed.id} baseline`
        : job.name;
  if (!authority.assured) return undefined;
  const at = new Date().toISOString();
  const options = { build: FRAMEWORK_VERSION };
  const admission = (await sql.begin((tx) =>
    "command" in job
      ? admitOperatorIn(tx, authority.owner, { feed: job.feed, at }, options)
      : "feed" in job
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
  const limits = "command" in job ? job.feed : undefined;
  const { gate, drained } = workGate(sql, authority, permit, {
    perMinute: limits?.requestLimits?.perMinute,
  });
  const budget = limits?.acquisitionLimits
    ? acquisitionBudget(limits.acquisitionLimits, transport, authority.signal)
    : undefined;
  const guarded = guardedFetch(budget?.fetch ?? transport, {
    ...guardOptionsFromEnv(),
    dispatch: gate,
  });
  const signal = budget?.signal ?? authority.signal;
  const work: JobWork = {
    gate,
    signal,
    accounts: storedAccounts(sql),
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
    budget?.close();
    await drained();
  }
}
