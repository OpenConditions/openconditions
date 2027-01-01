import { coreLog } from "@openconditions/core/server";
import {
  type CatalogFeed,
  guardedFetch,
  guardOptionsFromEnv,
  type ProviderAccounts,
} from "@openconditions/ingest-framework";
import { acquisitionBudget } from "../pipeline/acquisition-budget.js";
import { admitAuxiliaryIn, admitOperatorIn, admitWorkIn } from "./permit.js";
import { storedAccounts } from "./provider-account.js";
import { admit, carryOut, type Work, type WorkDeps } from "./work.js";

/** What a job outside the polls works with once it is admitted. */
export interface JobWork extends Pick<Work, "gate" | "signal" | "commit"> {
  /** The guarded fetch, each request of it checked and reserved like a poll's. */
  fetch: typeof fetch;
  /** The accounts of publishers with a budget, the same ones the polls spend from. */
  accounts: ProviderAccounts;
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

export interface JobDeps extends WorkDeps {
  /** The transport beneath the egress guard: undici's fetch, whose sockets the guard pins. */
  fetch: typeof fetch;
}

/** A job that was not admitted, or lost its authority: it changed nothing. */
export class JobRefused extends Error {}

const nameOf = (job: Job) =>
  "command" in job
    ? `${job.feed.id} ${job.command}`
    : "feed" in job
      ? `${job.feed.id} baseline`
      : job.name;

/**
 * Runs a job under a permit of its own, as a poll runs ({@link carryOut}). A
 * command keeps to the rate and the limits of its feed. Undefined when the job
 * was not admitted or lost its authority.
 */
export async function runJob<T>(
  deps: JobDeps,
  job: Job,
  run: (work: JobWork) => Promise<T>,
): Promise<T | undefined> {
  const { authority, fetch: transport } = deps;
  const name = nameOf(job);
  const at = new Date().toISOString();
  const admission = await admit(authority, (tx, owner, options) =>
    "command" in job
      ? admitOperatorIn(tx, owner, { feed: job.feed, at }, options)
      : "feed" in job
        ? admitWorkIn(
            tx,
            owner,
            { feed: job.feed, purpose: "baseline", scope: "baseline", at },
            options,
          )
        : admitAuxiliaryIn(tx, owner, { name: job.name, at }, options),
  );
  if ("refused" in admission) {
    coreLog.warn(`[ingest] ${name}: not started (${admission.refused.reason})`);
    return undefined;
  }
  const limits = "command" in job ? job.feed : undefined;
  const budget = limits?.acquisitionLimits
    ? acquisitionBudget(limits.acquisitionLimits, transport, authority.signal)
    : undefined;
  try {
    const end = await carryOut(deps, admission.permit, {
      name,
      ...(budget ? { ends: [budget.signal] } : {}),
      perMinute: limits?.requestLimits?.perMinute,
      run: ({ gate, signal, commit }) => {
        const guarded = guardedFetch(budget?.fetch ?? transport, {
          ...guardOptionsFromEnv(),
          dispatch: gate,
        });
        return run({
          gate,
          signal,
          commit,
          accounts: storedAccounts(authority.store),
          fetch: ((input, init) =>
            guarded(input, {
              ...init,
              signal: init?.signal ? AbortSignal.any([init.signal, signal]) : signal,
            })) as typeof fetch,
        });
      },
    });
    if ("result" in end) return end.result;
    coreLog.warn(`[ingest] ${name}: superseded`);
    return undefined;
  } finally {
    budget?.close();
  }
}
