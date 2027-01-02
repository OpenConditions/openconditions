import { coreLog } from "@openconditions/core/server";
import {
  type CatalogFeed,
  guardedFetch,
  guardOptionsFromEnv,
  type ProviderAccounts,
} from "@openconditions/ingest-framework";
import { lockInstanceRevision } from "@openconditions/storage";
import type { ImporterRunner } from "../importers/runner.js";
import { acquisitionBudget } from "../pipeline/acquisition-budget.js";
import { jobDependencies } from "../releases/dependencies.js";
import type { DispatchCheck } from "./dispatch.js";
import { admitAuxiliaryIn, admitOperatorIn, admitWorkIn } from "./permit.js";
import { storedAccounts } from "./provider-account.js";
import { admit, carryOut, type Work, type WorkDeps } from "./work.js";

/** What a job outside the polls works with once it is admitted. */
export interface JobWork extends Pick<Work, "gate" | "signal" | "commit"> {
  /** The guarded fetch, each request of it checked and reserved like a poll's. */
  fetch: typeof fetch;
  /** Check a particular target again at every redirect and retry. */
  fetchFor: (check: DispatchCheck) => typeof fetch;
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
      /** A command an operator runs on an instance, and the feed it asks for something. */
      command: string;
      dependencies?: readonly string[];
      instanceId: string;
      feed: CatalogFeed;
    };

export interface JobDeps extends WorkDeps {
  /** The fixed release of this scheduled job, even while the process adopts another. */
  importers?: ImporterRunner | undefined;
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
  run: (work: JobWork & Pick<Work, "permit">) => Promise<T>,
): Promise<T | undefined> {
  const { authority, fetch: transport } = deps;
  const name = nameOf(job);
  const at = new Date().toISOString();
  // Locate the actual reader before the short admission transaction.
  const reader =
    "command" in job
      ? undefined
      : await deps.importers?.artifact("name" in job ? "roads/osm" : "roads/sensors");
  const extra = "command" in job ? (job.dependencies ?? []) : reader ? [reader.digest] : [];
  const admission = await admit(authority, async (tx, owner, options) => {
    await lockInstanceRevision(tx);
    const dependencies = await jobDependencies(
      tx,
      "name" in job ? job.name : job.feed.id,
      extra,
      reader?.release,
    );
    if (!dependencies) return { refused: { reason: "not_approved" } };
    const admitted = await ("command" in job
      ? admitOperatorIn(tx, owner, { feed: job.feed, instanceId: job.instanceId, at }, options)
      : "feed" in job
        ? admitWorkIn(
            tx,
            owner,
            { feed: job.feed, purpose: "baseline", scope: "baseline", at },
            options,
          )
        : admitAuxiliaryIn(tx, owner, { name: job.name, at }, options));
    if ("permit" in admitted)
      await tx`
      UPDATE conditions.source_poll_attempt SET release_dependencies=${dependencies}::text[]
       WHERE id=${admitted.permit.attemptId}`;
    return admitted;
  });
  if ("refused" in admission) {
    coreLog.warn(`[ingest] ${name}: not started (${admission.refused.reason})`);
    return undefined;
  }
  const limits = "command" in job ? job.feed.acquisitionLimits : undefined;
  const budget = limits ? acquisitionBudget(limits, authority.signal) : undefined;
  try {
    const end = await carryOut(deps, admission.permit, {
      name,
      ...(budget ? { ends: [budget.signal] } : {}),
      run: ({ gate, signal, commit }) => {
        const fetchFor = (check?: DispatchCheck): typeof fetch => {
          const guarded = guardedFetch(transport, {
            ...guardOptionsFromEnv(),
            dispatch: (request) => gate(request, { check }),
            ...(budget ? { metered: budget.metered } : {}),
          });
          return ((input, init) =>
            guarded(input, {
              ...init,
              signal: init?.signal ? AbortSignal.any([init.signal, signal]) : signal,
            })) as typeof fetch;
        };
        return run({
          permit: admission.permit,
          gate,
          signal,
          commit,
          accounts: storedAccounts(authority.store),
          fetch: fetchFor(),
          fetchFor,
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
