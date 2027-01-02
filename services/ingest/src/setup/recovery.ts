import {
  coreLog,
  type InstanceRecovery,
  REVISIONED_CLASSES,
  type RecoveryOrigin,
  readRecovery,
  releaseHold,
} from "@openconditions/core/server";
import { plannedBy } from "@openconditions/importer-contract";
import {
  type CatalogFeed,
  guardOptionsFromEnv,
  PUN_BUDGET,
  PUN_HOST,
} from "@openconditions/ingest-framework";
import { parseRecordId } from "@openconditions/model";
import { productionRegistry } from "@openconditions/model-registry";
import {
  enforceErasures,
  eraseRecords,
  liftRecord,
  readInstanceRevision,
  StaleRevisionError,
} from "@openconditions/storage";
import type postgres from "postgres";
import { planAcquisition } from "../acquisition/plan.js";
import { policiesOf } from "../acquisition/stored.js";
import { WITHHELD_BY } from "../acquisition/withheld-by.js";
import { knownCommit } from "../authority/known-commit.js";
import { factsOf, slotOf } from "../domains.js";
import { type Basis, type InstanceContext, readBasis, selectUnder } from "../instance/basis.js";
import { commitPrepared } from "../instance/commit.js";
import { InvalidChange } from "../instance/configuration.js";
import { type Actor, type Decision, recordDecision } from "../instance/decisions.js";
import { type ArchiveReadiness, archiveRecovery } from "../pipeline/archive-recovery.js";
import { JMA_DAILY_BYTES } from "../pipeline/jma-answers.js";
import { lostAnswerSec } from "../pipeline/run-types.js";
import { type SetupNeeds, stillNeeded } from "./restore.js";
import { recoveryTrial } from "./trial.js";

/**
 * An installation that was restored, from the moment it is held until its data is back:
 * what it may do, what it is waiting for, and what never comes back.
 */

const MINUTE_MS = 60_000;
/** Past a request's own deadline: until nothing of it can be under way, and a publisher's minute is over. */
const SETTLE_MS = 2 * MINUTE_MS;

/**
 * How long a feed is left alone after a restore. Nothing asked of it before may still be
 * on its way, and nobody knows when it was asked last: as after any other loss, it is asked
 * again after its shortest interval or sooner ({@link lostAnswerSec}), and not before whatever
 * its publisher or an account limits by the day renews.
 */
export function waitAfterRestore(
  feed: CatalogFeed,
  env: NodeJS.ProcessEnv,
): { seconds: number; nextDay: boolean } {
  const { accessMode, cadenceSec, dailyByAccount, endpoints, requestLimits } = feed;
  const polled = accessMode !== "on_demand";
  const answers = Object.values(endpoints).map(({ timeoutSec = 0 }) => timeoutSec * 1000);
  const transportMs = Math.max(guardOptionsFromEnv(env).timeoutMs, ...answers) + SETTLE_MS;
  return {
    seconds: Math.max(
      transportMs / 1000,
      polled ? Math.min(cadenceSec, lostAnswerSec(feed)) : 0,
      usesMirror(feed) ? PUN_BUDGET.windowMs / 1000 : 0,
    ),
    // A cell has its own counter. Dispatch also checks shared account limits,
    // including on feeds that do not declare a limit themselves.
    nextDay: dailyByAccount !== undefined || (polled && requestLimits?.perDay !== undefined),
  };
}

/**
 * What was asked of publishers before the loss is not known: each budget counts
 * as spent until its window is over, whatever a restored database says of it. That
 * goes for every feed of the catalogue, since the lost installation may have asked
 * one that was approved later.
 */
async function holdUncertain(
  tx: postgres.TransactionSql,
  feeds: readonly CatalogFeed[],
  env: NodeJS.ProcessEnv,
): Promise<void> {
  // The mirror's rolling window can outlast both the request and a UTC day.
  // Open it first so admission waits at least as long as the account will.
  if (feeds.some(usesMirror)) {
    await tx`
      INSERT INTO conditions.provider_account (key, opened_at, requests, bytes)
      VALUES (${PUN_HOST}, clock_timestamp(), ${PUN_BUDGET.requests}, ${PUN_BUDGET.bytes})
      ON CONFLICT (key) DO UPDATE SET opened_at = excluded.opened_at,
        requests = excluded.requests, bytes = excluded.bytes`;
  }
  const waits = feeds.map((feed) => waitAfterRestore(feed, env));
  // As a request of the lost installation that may still be on its way; no work of the source starts over it.
  await tx`
    INSERT INTO conditions.dispatch_reservation
      (source_id, scope, attempt_id, role, incarnation, generation, host, reserved_at, clear_at)
    SELECT f.id, 'source', 0, 'operator', 0, 0, 'before the restore', clock_timestamp(),
           GREATEST(clock_timestamp() + make_interval(secs => f.secs),
                    CASE WHEN f.daily THEN
                      (date_trunc('day', now() AT TIME ZONE 'UTC') + interval '1 day')
                        AT TIME ZONE 'UTC' END)
      FROM unnest(${feeds.map(({ id }) => id)}::text[], ${waits.map((w) => w.seconds)}::float8[],
                  ${waits.map((w) => w.nextDay)}::boolean[]) AS f (id, secs, daily)`;
  const limited = feeds.filter(
    ({ accessMode, requestLimits: { perMinute, perDay } = {} }) =>
      accessMode === "on_demand" && (perMinute ?? perDay) !== undefined,
  );
  await tx`
    INSERT INTO conditions.on_demand_quota AS q (source_id, tokens, refilled_at, days)
    SELECT f.id, 0, now(),
           jsonb_build_object(to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD'), f.used)
      FROM unnest(${limited.map(({ id }) => id)}::text[],
                  ${limited.map(({ requestLimits }) => requestLimits?.perDay ?? 0)}::int[]) AS f (id, used)
    ON CONFLICT (source_id) DO UPDATE SET tokens = 0, refilled_at = excluded.refilled_at,
      days = q.days || excluded.days`;
  const egress = env["OPENCONDITIONS_JMA_EGRESS_ID"]?.trim();
  if (egress && feeds.some(sharesBudget)) {
    await tx`
      INSERT INTO conditions.jma_budget (egress, day, used)
      VALUES (${egress}, (now() AT TIME ZONE 'UTC')::date, ${JMA_DAILY_BYTES})
      ON CONFLICT (egress, day) DO UPDATE SET used = excluded.used`;
  }
}

const usesMirror = (feed: CatalogFeed) => factsOf(feed).delivery === "generation";
const sharesBudget = (feed: CatalogFeed) => plannedBy(slotOf(feed), feed)?.sharedBudget === true;

/** Until when a feed's budget of before the restore counts as spent; undefined once it does not. */
function budgetUntil(feed: CatalogFeed, resumedAt: Date, now: Date): Date | undefined {
  const midnight = new Date(resumedAt);
  midnight.setUTCHours(24, 0, 0, 0);
  const until = usesMirror(feed)
    ? new Date(resumedAt.getTime() + PUN_BUDGET.windowMs)
    : sharesBudget(feed) ||
        feed.requestLimits?.perDay !== undefined ||
        feed.dailyByAccount !== undefined
      ? midnight
      : undefined;
  return until !== undefined && until > now ? until : undefined;
}

const isErasable = (id: string) =>
  (REVISIONED_CLASSES as readonly string[]).includes(parseRecordId(id)?.class ?? "");

/**
 * Erases once more what was erased after the instance was last saved, by the ids
 * that only whoever kept the request still knows. What the restored database holds
 * of them goes at once, and nobody brings it again. All of them are erased, or none.
 */
export async function repeatErasures(
  { sql, instanceId }: InstanceContext,
  ids: readonly string[],
  who: Actor,
): Promise<Decision> {
  if (ids.length === 0 || !ids.every(isErasable)) {
    throw new InvalidChange(
      "name each situation, feature or offer by its full id, as oc:situation:<instance>:<local id>",
    );
  }
  let decision: Decision | undefined;
  await eraseRecords(
    // Whoever is told of the decision is told what became of it.
    { begin: (write) => knownCommit(sql, write) },
    ids,
    { registry: productionRegistry(), instanceId, now: new Date().toISOString() },
    async (tx, before) => {
      decision = await recordDecision(tx, {
        ...who,
        action: "erase",
        baseRevision: before.revision,
        revision: (await readInstanceRevision(tx)).revision,
        outcome: "restricted",
        // An erased id says whom it was about: the record keeps how many, never which.
        review: { records: ids.length },
        result: {},
      });
    },
  );
  if (decision === undefined) throw new Error("the erasure was not recorded");
  return decision;
}

/** Ends the erasure of a record; undefined where none stands. */
export async function liftErasure(
  { sql }: InstanceContext,
  id: string,
  who: Actor,
): Promise<Decision | undefined> {
  let decision: Decision | undefined;
  await liftRecord({ begin: (write) => knownCommit(sql, write) }, id, async (tx, before) => {
    decision = await recordDecision(tx, {
      ...who,
      action: "lift",
      baseRevision: before.revision,
      revision: (await readInstanceRevision(tx)).revision,
      outcome: "committed",
      // As with an erasure, never which record.
      review: {},
      result: {},
    });
  });
  return decision;
}

/**
 * Removes what a restored instance holds of records whose erasure it knows of.
 * Nobody writes to it while it is held, so nothing of them is there when it goes on. While
 * any may be left, it does not.
 */
async function removeErased({ sql, instanceId }: InstanceContext): Promise<void> {
  const now = () => new Date().toISOString();
  try {
    const found = await enforceErasures(sql, { registry: productionRegistry(), instanceId, now });
    if (found > 0) coreLog.warn(`[ingest] removed ${found} record(s) that were erased here`);
  } catch (cause) {
    const why = cause instanceof Error ? cause.message : String(cause);
    throw new InvalidChange(
      `what was erased could not be removed from the restored data, so the instance stays held: ${why}`,
      { cause },
    );
  }
}

/** What an operator confirms when a restored instance goes on: nobody but them can know either. */
export interface ResumeRequest extends Actor {
  /** No process of the lost installation runs any more, here or elsewhere. */
  previousStopped: boolean;
  /** Everything denied, revoked, erased or blocked since what it was restored from is applied here. */
  restrictionsCurrent: boolean;
}

/** What an instance was restored from, as its operator is told. */
const RESTORED_FROM: Record<RecoveryOrigin, string> = { setup: "export", database: "backup" };

/**
 * Lets a restored instance go on. From here it asks publishers again, each once
 * the budget of before is certainly free, and serves what it holds and what comes
 * in. It is refused until the operator confirmed both things that what it was
 * restored from cannot know, and until nothing is held any more of what was erased.
 */
export async function resumeInstance(
  ctx: InstanceContext,
  { previousStopped, restrictionsCurrent, ...who }: ResumeRequest,
): Promise<Decision> {
  // Before the instance is read as it will go on: any other erasure or change after that moves
  // the revision this goes by, and is refused below.
  const restored = await readRecovery(ctx.sql);
  if (restored?.resumedAt === null && previousStopped && restrictionsCurrent) {
    await removeErased(ctx);
  }
  const held = await readBasis(ctx);
  if (held.recovery === undefined) throw new InvalidChange("this installation was not restored");
  if (held.recovery.resumedAt !== null) throw new InvalidChange("it was resumed already");
  if (held.installed === undefined) {
    throw new InvalidChange(
      `it has no release to go on with (${held.unreadable ?? "none is installed"}): import and apply one first`,
    );
  }
  if (!previousStopped) {
    throw new InvalidChange(
      "two installations of one instance would spend its publishers' budgets twice and answer its peers with two histories: confirm that the earlier one is stopped for good",
    );
  }
  if (!restrictionsCurrent) {
    throw new InvalidChange(
      `the ${RESTORED_FROM[held.recovery.origin]} is of ${held.recovery.exportedAt.toISOString()}: deny, revoke, erase and block again what was since then, including earlier requests still pending at that time, and confirm it`,
    );
  }
  const { recovery } = held;
  const trial = await recoveryTrial(ctx, held, held.installed, {});
  const { feeds } = trial.ready.selection.catalog;
  const approved = feeds.filter(({ id }) => trial.ready.next.approvals.get(id)?.review != null);
  const release = async (tx: postgres.TransactionSql) => {
    const [current] = await tx<
      {
        release: string | null;
        restored_at: Date;
        exported_revision: string;
      }[]
    >`
      SELECT s.release, r.restored_at, r.exported_revision
        FROM conditions.instance_state s CROSS JOIN conditions.instance_recovery r
       FOR UPDATE OF r`;
    if (
      !current ||
      current.release !== held.configuration.release ||
      current.restored_at.getTime() !== recovery.restoredAt.getTime() ||
      Number(current.exported_revision) !== recovery.exportedRevision
    ) {
      throw new InvalidChange("the restored instance changed: check it again before resuming");
    }
    await trial.recheck(tx);
    if (!(await releaseHold(tx))) throw new InvalidChange("it was resumed already");
    await holdUncertain(tx, feeds, ctx.env);
  };

  // Reconcile approvals, reserve the uncertain windows and release the hold
  // together. A lost process cannot leave half a resumption in force.
  try {
    const decision = await commitPrepared(
      ctx,
      held,
      trial.ready,
      {
        ...who,
        action: "resume",
        baseRevision: held.revision.revision,
        review: { previousStopped, restrictionsCurrent, release: trial.ready.preview.release },
        result: { feeds: approved.map(({ id }) => id).sort(), waiting: trial.waiting },
      },
      undefined,
      trial.owners,
      release,
    );
    if (!decision) throw new InvalidChange("resumption was not recorded");
    return decision;
  } catch (error) {
    if (!(error instanceof StaleRevisionError)) throw error;
    throw new InvalidChange(`the restored instance changed: ${error.message}`);
  }
}

/** How one product of a restored instance stands. */
interface ProductRecovery {
  /** `<domain>/<product>`, as `roads/events`. */
  product: string;
  /**
   * `rebuilding` while one of its feeds was not read whole yet, so what is served
   * of it is a part; `waiting` while none of them can be; else `current`.
   */
  state: "current" | "rebuilding" | "waiting";
  current: string[];
  rebuilding: string[];
  /** The feeds that need something first, each with what. */
  waiting: { id: string; why: string }[];
}

/**
 * What a held instance waits for before it may go on: `release`, one this
 * service can run; `previous_stopped` and `restrictions_current`, its operator's
 * word, see {@link ResumeRequest}.
 */
type HoldCondition = "release" | "previous_stopped" | "restrictions_current";

export interface RecoveryStatus {
  /** `held`: nothing is asked, served or answered. `complete`: every product is current or waits for its operator. */
  state: "held" | "rebuilding" | "complete";
  origin: RecoveryOrigin;
  /** Empty once it goes on. */
  holds: HoldCondition[];
  /** What the lost installation had and this one still has to be given; absent once nothing is. */
  needs?: SetupNeeds;
  /** Of when what it was restored from is. */
  exportedAt: string;
  exportedRevision: number;
  restoredAt: string;
  resumedAt?: string;
  products: ProductRecovery[];
  /** What no feed brings back, and what that means from now on. */
  lost: { what: string; until?: string }[];
}

/** Wait for the selected bulk feeds, then report a partial archive if any are still missing. */
export async function archiveReadiness(sql: postgres.Sql): Promise<ArchiveReadiness> {
  return (await archiveRecovery(sql))?.state ?? "ready";
}

function lostOf(
  { origin, exportedAt, restoredAt }: InstanceRecovery,
  feeds: readonly CatalogFeed[],
) {
  const unrepeated = feeds
    .filter((feed) =>
      factsOf(feed).state.some((state) =>
        ["source-clock", "message-window", "checkpoint"].includes(state),
      ),
    )
    .map(({ id }) => id);
  const corrections =
    unrepeated.length > 0
      ? [
          {
            what: `reports and corrections their publishers do not repeat: ${unrepeated.join(", ")}`,
          },
        ]
      : [];
  if (origin === "database") {
    return [
      {
        what: `everything collected, reported and decided between ${exportedAt.toISOString()} and ${restoredAt.toISOString()}`,
      },
      {
        what: "the event history peers read: they see a new epoch and a gap, and walk what holds now",
      },
      ...corrections,
    ];
  }
  const before = restoredAt.toISOString();
  return [
    { what: `readings, rollups, revisions and archives of before ${before}` },
    {
      what: "speed profiles, which depend on enough new readings for each weekday and hour after resuming",
    },
    {
      what: "crowd reports, votes, reviews and reputations, and contributors' tokens issued before",
    },
    {
      what: "the event history peers read: they see a new epoch and a gap, and walk what holds now",
    },
    { what: "the record of who decided what before; what was decided came with the export" },
    ...corrections,
  ];
}

/** How far a restored instance is; undefined for one that was never restored. */
export async function recoveryStatus(
  ctx: InstanceContext,
  basis: Basis,
  now: Date = new Date(),
): Promise<RecoveryStatus | undefined> {
  const { recovery, installed, configuration, stored } = basis;
  if (recovery === undefined) return undefined;
  const held = recovery.resumedAt === null;
  const [kept] = await ctx.sql<{ needs: SetupNeeds | null }[]>`
    SELECT report -> 'needs' AS needs FROM conditions.instance_recovery`;
  const needs =
    kept?.needs &&
    stillNeeded(kept.needs, ctx.env, (account) => {
      const login = basis.credentials.grants.get(account);
      return login !== undefined && login.rejectedAt === null;
    });
  const holds: HoldCondition[] = held
    ? [
        ...(installed === undefined ? (["release"] as const) : []),
        "restrictions_current",
        "previous_stopped",
      ]
    : [];
  const common = {
    origin: recovery.origin,
    holds,
    ...(needs ? { needs } : {}),
    exportedAt: recovery.exportedAt.toISOString(),
    exportedRevision: recovery.exportedRevision,
    restoredAt: recovery.restoredAt.toISOString(),
    ...(recovery.resumedAt ? { resumedAt: recovery.resumedAt.toISOString() } : {}),
  };
  if (installed === undefined) {
    return {
      state: held ? "held" : "rebuilding",
      ...common,
      products: [],
      lost: lostOf(recovery, []),
    };
  }
  const accepted = new Set(
    (
      await ctx.sql<{ source: string }[]>`SELECT source FROM conditions.accepted_after_restore()`
    ).map(({ source }) => source),
  );
  const selection = selectUnder(ctx, "primary", installed, configuration, basis);
  const plan = planAcquisition(selection, stored.approvals, policiesOf(stored));
  const selected = installed.catalog.feeds.filter(({ id }) => configuration.feeds.has(id));
  const reservations = await ctx.sql<{ source_id: string; until: Date }[]>`
    SELECT source_id, max(clear_at) AS until FROM conditions.dispatch_reservation
     WHERE role = 'operator' AND attempt_id = 0 AND clear_at > ${now}
     GROUP BY source_id`;
  const reserved = new Map(reservations.map(({ source_id, until }) => [source_id, until]));
  const products = new Map<string, ProductRecovery>();
  let awaitingPoll = false;
  for (const feed of selected) {
    const product = `${feed.domain}/${feed.product}`;
    const entry = products.get(product) ?? {
      product,
      state: "current",
      current: [],
      rebuilding: [],
      waiting: [],
    };
    products.set(product, entry);
    const { state, changes } = plan.decisions.get(feed.id) ?? {};
    const denied = !changes?.length && stored.policies.get(feed.id)?.policy.reason === "operator";
    const budget = recovery.resumedAt && budgetUntil(feed, recovery.resumedAt, now);
    const reservation = reserved.get(feed.id);
    const until = reservation && (!budget || reservation > budget) ? reservation : budget;
    const missing = plan.unprovided.get(feed.id)?.message;
    if (
      state === "approved" &&
      !missing &&
      feed.accessMode !== "on_demand" &&
      !accepted.has(feed.id)
    ) {
      awaitingPoll = true;
    }
    const why =
      state === "review_required"
        ? denied
          ? WITHHELD_BY.operator
          : "its terms or requests are others than the ones approved: review it"
        : state !== "approved"
          ? `it is ${state}`
          : (missing ??
            (until && !accepted.has(feed.id)
              ? `${budget ? "how much of its publisher's daily limit was used" : "what was asked of its publisher"} before is not known: asked again from ${until.toISOString()}`
              : undefined));
    if (why !== undefined) entry.waiting.push({ id: feed.id, why });
    // A read fetches what it needs of an on-demand source, so none of it is missing.
    else if (feed.accessMode === "on_demand" || accepted.has(feed.id)) entry.current.push(feed.id);
    else entry.rebuilding.push(feed.id);
  }
  for (const entry of products.values()) {
    if (entry.rebuilding.length > 0) entry.state = "rebuilding";
    else if (entry.current.length === 0) entry.state = "waiting";
  }
  const all = [...products.values()].sort((a, b) => (a.product < b.product ? -1 : 1));
  return {
    state: held ? "held" : awaitingPoll ? "rebuilding" : "complete",
    ...common,
    products: all,
    lost: lostOf(recovery, selected),
  };
}
