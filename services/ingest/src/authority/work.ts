import { setTimeout as delay } from "node:timers/promises";
import { coreLog } from "@openconditions/core/server";
import { type DispatchGate, FRAMEWORK_VERSION } from "@openconditions/ingest-framework";
import type postgres from "postgres";
import { workGate } from "./dispatch.js";
import type { RoleOwner, WorkAuthority } from "./lease.js";
import {
  type Admission,
  type AttemptTerminal,
  closeSuperseded,
  forgetEnded,
  guardEffects,
  NOTHING_PUBLISHED,
  type Refusal,
  rememberEnded,
  type WorkPermit,
  WorkSuperseded,
} from "./permit.js";

/** One admitted piece of work: what it may do until it ends. */
export interface Work {
  permit: WorkPermit;
  /** Passed by every request of the work, before it is sent. */
  gate: DispatchGate;
  /** Aborts when the work's authority ends: nothing more may be sent or stored. */
  signal: AbortSignal;
  /** Runs `write` in one transaction that commits only while the work has its authority. */
  commit: <T>(write: (tx: postgres.TransactionSql) => Promise<T>) => Promise<T>;
  /** Like {@link commit}, and closes the work in that transaction with the terminal `write` came to. */
  close: (write: (tx: postgres.TransactionSql) => Promise<AttemptTerminal>) => Promise<void>;
  /** Whether a transaction closed it; one of the caller's own that does says so here. */
  closed: boolean;
}

export interface WorkDeps {
  authority: WorkAuthority;
  /** Where the work stores what it came to. */
  sql: Pick<postgres.Sql, "begin">;
}

/** How long and until when work waits for a request of earlier work that may still be under way. */
export interface AdmissionWait {
  withinMs: number;
  signal: AbortSignal;
}

/**
 * Admits one piece of work in a transaction of the authority's own store, which
 * `admit` may refuse or end by throwing. Work whose only hindrance is an
 * earlier request waits for it with `wait`: after a restart that is the last
 * request of the process before.
 */
export async function admit(
  authority: WorkAuthority,
  decide: (
    tx: postgres.TransactionSql,
    owner: RoleOwner,
    options: { build: string },
  ) => Promise<Admission>,
  wait?: AdmissionWait,
): Promise<Admission> {
  const deadline = performance.now() + (wait?.withinMs ?? 0);
  for (;;) {
    if (!authority.assured) return { refused: { reason: "not_owner" } };
    const admission = (await authority.store.begin((tx) =>
      decide(tx, authority.owner, { build: FRAMEWORK_VERSION }),
    )) as Admission;
    if ("permit" in admission) {
      forgetEnded(admission.permit);
      return admission;
    }
    const { refused } = admission;
    if (wait === undefined || refused.reason !== "outstanding") return admission;
    const waitMs = refused.waitMs + 100;
    if (performance.now() + waitMs > deadline) return admission;
    try {
      await delay(waitMs, undefined, { signal: AbortSignal.any([authority.signal, wait.signal]) });
    } catch {
      return admission;
    }
  }
}

export interface WorkPlan<T> {
  /** Names the work in the log. */
  name: string;
  /** Ends the work besides the loss of its role. */
  ends?: readonly AbortSignal[];
  /** The publisher's stated rate, which a process that takes over has to leave free. */
  perMinute?: number | undefined;
  run: (work: Work) => Promise<T>;
  /**
   * What a failed run stores, within the transaction that closes it. Default:
   * that it failed, and why.
   */
  failed?: (tx: postgres.TransactionSql, err: unknown) => Promise<AttemptTerminal>;
  /** An error of the run as the log and its attempt may show it, without the feed's secrets. */
  describe?: (err: unknown) => string;
  /** Why an aborted run counts as never wanted, if it does; default it lost its authority. */
  unwanted?: () => string | undefined;
}

/** How a piece of work ended. A failure is thrown, once the work is closed. */
export type WorkEnd<T> = { result: T } | { refused: Refusal } | { superseded: string };

/**
 * Carries admitted work out and closes it, once and whatever becomes of it. Each
 * request is checked when it is sent and each write when it commits. Work that
 * lost its authority changed nothing and is closed as superseded; a run that
 * fails is closed with what it came to, and its error is thrown on. An end
 * that cannot be stored is remembered (`rememberEnded`), so the next work of the
 * scope, or the next maintenance, closes it.
 */
export async function carryOut<T>(
  { authority, sql }: WorkDeps,
  permit: WorkPermit,
  plan: WorkPlan<T>,
): Promise<WorkEnd<T>> {
  const started = Date.now();
  const refused = new AbortController();
  const { gate, drained } = workGate(authority, permit, { perMinute: plan.perMinute });
  const signal = AbortSignal.any([refused.signal, authority.signal, ...(plan.ends ?? [])]);
  const describe =
    plan.describe ?? ((err: unknown) => (err instanceof Error ? err.message : String(err)));
  const end = (outcome: "changed" | "failed", error: string | null): AttemptTerminal => ({
    ...NOTHING_PUBLISHED,
    outcome,
    error,
    durationMs: Date.now() - started,
  });
  const work: Work = {
    permit,
    signal,
    // Once one request was refused, the rest of a fan-out need not ask.
    gate: (request) =>
      gate(request).catch((err: unknown) => {
        if (err instanceof WorkSuperseded) refused.abort(err);
        throw err;
      }),
    commit: <R>(write: (tx: postgres.TransactionSql) => Promise<R>) =>
      sql.begin(async (tx) => {
        const written = await write(tx);
        await guardEffects(tx, permit);
        return written;
      }) as Promise<R>,
    close: async (write) => {
      await sql.begin(async (tx) => guardEffects(tx, permit, await write(tx)));
      work.closed = true;
    },
    closed: false,
  };
  try {
    const result = await plan.run(work);
    if (!work.closed) await work.close(async () => end("changed", null));
    return { result };
  } catch (err) {
    const unwanted = plan.unwanted?.();
    if (err instanceof WorkSuperseded || signal.aborted || unwanted !== undefined) {
      const why = unwanted ?? describe(signal.aborted ? signal.reason : err);
      await leave(authority, plan.name, permit, why, describe);
      return { superseded: why };
    }
    if (!work.closed) {
      const why = describe(err);
      const failed = plan.failed ?? (async () => end("failed", why.slice(0, 1_000)));
      await work
        .close((tx) => failed(tx, err))
        .catch(async (closeErr: unknown) => {
          const error = describe(closeErr);
          coreLog.error(`[ingest] ${plan.name}: could not record how it failed:`, error);
          await leave(authority, plan.name, permit, why, describe);
        });
    }
    throw err;
  } finally {
    await drained();
  }
}

/** Closes work that stored nothing, or remembers that it ended; never throws. */
async function leave(
  authority: WorkAuthority,
  name: string,
  permit: WorkPermit,
  why: string,
  describe: (err: unknown) => string,
): Promise<void> {
  try {
    await closeSuperseded(authority.store, permit, why.slice(0, 1_000));
  } catch (err) {
    coreLog.error(`[ingest] ${name}: could not close attempt ${permit.attemptId}:`, describe(err));
    rememberEnded(permit);
  }
}
