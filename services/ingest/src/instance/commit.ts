import { type PolicyTransition, sameHold } from "@openconditions/ingest-framework";
import {
  advanceInstanceRevision,
  applySourcePolicies,
  lockInstanceRevision,
  StaleRevisionError,
  syncSourcesIn,
} from "@openconditions/storage";
import type postgres from "postgres";
import type { NextState } from "../acquisition/plan.js";
import {
  type Approval,
  generationAfter,
  readApprovals,
  type StoredState,
  writeApprovals,
} from "../acquisition/stored.js";
import { knownCommit } from "../authority/known-commit.js";
import { storeRelease } from "../releases/store.js";
import { catalogueSources } from "../sources.js";
import { type Basis, type InstanceContext, readKeptStates } from "./basis.js";
import { type Configuration, writeConfiguration } from "./configuration.js";
import { readStandings } from "./consumers.js";
import { type Actor, type Decision, recordDecision } from "./decisions.js";
import { blocksAtOnce, isTrusted, type Prepared, unreadableStates } from "./preview.js";

/** The approvals of `next` that `stored` does not hold as they are. */
function changedApprovals(stored: StoredState, next: NextState): [string, Approval][] {
  return [...next.approvals].filter(([id, approval]) => {
    const prior = stored.approvals.get(id);
    return (
      prior?.epoch !== approval.epoch ||
      prior.review !== approval.review ||
      prior.delegated !== approval.delegated ||
      prior.generation !== approval.generation ||
      prior.schedule !== approval.schedule ||
      prior.blocked !== approval.blocked
    );
  });
}

/** The sources whose policy or hold `next` moves, new ones left out. */
const changedPolicies = (stored: StoredState, next: NextState): [string, PolicyTransition][] =>
  [...next.policies].filter(
    ([id, { changed, policy }]) =>
      stored.policies.has(id) &&
      (changed || !sameHold(policy.hold, stored.policies.get(id)?.policy.hold)),
  );

/**
 * Holds the instance as `basis` found it until the transaction ends, or throws
 * {@link StaleRevisionError}: no other decision comes in between, and with the
 * approvals held no publication, admission or request of any feed either.
 * What a poll moves on by itself is read again after this.
 */
async function holdBasis(tx: postgres.TransactionSql, basis: Basis): Promise<void> {
  const { revision } = basis.revision;
  const now = await lockInstanceRevision(tx);
  if (now.revision !== revision) {
    throw new StaleRevisionError(
      `the instance is at revision ${now.revision}, not ${revision}: preview the change again`,
    );
  }
  await tx`SELECT 1 FROM conditions.source_approval ORDER BY source_id FOR UPDATE`;
  const { approvals } = basis.stored;
  const stands = await readApprovals(tx);
  const moved = [...new Set([...stands.keys(), ...approvals.keys()])].find(
    (id) =>
      stands.get(id)?.epoch !== approvals.get(id)?.epoch ||
      stands.get(id)?.generation !== approvals.get(id)?.generation,
  );
  if (moved !== undefined) {
    throw new StaleRevisionError(
      `the approval of ${moved} changed meanwhile: preview the change again`,
    );
  }
}

/** What a commit records beside what it changes. */
export interface CommitRecord extends Actor {
  action: string;
  baseRevision: number;
  /** The digest of the preview that was decided on. */
  preview?: string;
  review: unknown;
  result: Readonly<Record<string, unknown>>;
}

/**
 * The part of a change that only takes away, in a transaction of its own
 * before anything that can fail: feeds deselected or paused, readers taken back,
 * and what a trusted catalogue allows no longer. It waits for no other process,
 * no reader and no provider, and nothing that fails afterwards undoes it.
 * Returns the decision as far as it is in force by that, which whatever follows
 * completes, or undefined when there was nothing.
 */
export async function commitRestrictions(
  sql: postgres.Sql,
  basis: Basis,
  prepared: Prepared,
  record: CommitRecord,
): Promise<Decision | undefined> {
  const { stored, configuration: before, revision } = basis;
  const { next, configuration, preview, target } = prepared;
  const tightened = isTrusted(preview)
    ? new Map(changedPolicies(stored, next).filter(([, step]) => step.tightened))
    : new Map<string, PolicyTransition>();
  const ended = new Set([...tightened.keys()]);
  const blocked = new Map<string, Approval>();
  for (const [id, approval] of stored.approvals) {
    if (approval.review === null) continue;
    const after = next.approvals.get(id);
    if (before.feeds.has(id) && !configuration.feeds.has(id)) ended.add(id);
    else if (!approval.blocked && after?.review != null && after.blocked) {
      if (!blocksAtOnce(basis, target, after.blocked)) continue;
      const stopped = { ...approval, blocked: after.blocked };
      blocked.set(id, { ...stopped, generation: generationAfter(approval, stopped) });
    }
  }
  if (ended.size + blocked.size === 0) return undefined;
  const approvals = [
    ...[...ended].flatMap((id): [string, Approval][] => {
      const prior = stored.approvals.get(id);
      const gone = { review: null, delegated: false, blocked: null };
      const after = next.approvals.get(id);
      // The one the change gives again starts from the epoch this one ends with.
      if (prior?.review != null) return [[id, { ...prior, ...gone, epoch: prior.epoch + 1 }]];
      return tightened.has(id) && after ? [[id, { ...after, ...gone }]] : [];
    }),
    ...[...blocked].filter(([id]) => !ended.has(id)),
  ];
  const reduced: Configuration = {
    ...before,
    feeds: new Map(
      [...before.feeds].flatMap(([id, settings]) => {
        const after = configuration.feeds.get(id);
        return after ? [[id, { ...settings, paused: settings.paused || after.paused }]] : [];
      }),
    ),
  };
  return knownCommit(sql, async (tx) => {
    await holdBasis(tx, basis);
    await applySourcePolicies(tx, tightened);
    await writeApprovals(tx, approvals);
    await writeConfiguration(tx, before, reduced);
    const advanced = await advanceInstanceRevision(tx, {
      expected: revision.revision,
      restricts: tightened.size > 0,
    });
    return recordDecision(tx, { ...record, revision: advanced, outcome: "restricted" });
  });
}

/**
 * Puts a prepared change in force in one transaction: the release with its
 * content, the sources as its catalogue describes them, settings, approvals, the
 * next revision and the record of the decision, which completes that of what was
 * taken away for it (`opened`). Throws, leaving all of it as it
 * was, when the instance moved on since the basis was read, or what its polls
 * stored meanwhile would have made it another decision. Returns undefined when there
 * was nothing to change, which is not recorded either.
 */
export async function commitPrepared(
  ctx: Pick<InstanceContext, "sql" | "secretsKey">,
  basis: Basis,
  prepared: Prepared,
  record: CommitRecord,
  opened?: Decision,
): Promise<Decision | undefined> {
  const { stored, revision, configuration: before } = basis;
  const { next, configuration, target, selection } = prepared;
  return knownCommit(ctx.sql, async (tx) => {
    await holdBasis(tx, basis);
    await assertStillDecided(tx, basis, prepared);
    const { release } = target;
    const replaced = before.release !== release.digest;
    if (replaced || basis.held.every(({ digest }) => digest !== release.digest)) {
      await storeRelease(tx, ctx.secretsKey, release, release.voucher, false);
    }
    const approvals = changedApprovals(stored, next);
    const policies = changedPolicies(stored, next);
    await syncSourcesIn(tx, catalogueSources(selection.catalog), next.policies);
    await writeApprovals(tx, approvals);
    const configured = { ...configuration, release: release.digest };
    await writeConfiguration(tx, before, {
      ...configured,
      previousRelease: replaced ? before.release : configuration.previousRelease,
    });
    const settled =
      !replaced &&
      approvals.length + policies.length === 0 &&
      sameConfiguration(before, configuration);
    if (settled) {
      const { revision: since } = opened ?? {};
      return since === undefined
        ? undefined
        : recordDecision(tx, { ...record, revision: since, outcome: "committed" }, opened);
    }
    const advanced = await advanceInstanceRevision(tx, {
      expected: revision.revision,
      restricts: policies.some(([, step]) => step.tightened),
    });
    return recordDecision(tx, { ...record, revision: advanced, outcome: "committed" }, opened);
  });
}

const sameConfiguration = (a: Configuration, b: Configuration): boolean => {
  const text = ({ feeds, local, pinned, capacity }: Configuration) =>
    JSON.stringify([
      pinned,
      Object.entries(capacity).sort(byId),
      [...feeds].sort(byId),
      [...local].sort(byId),
    ]);
  return text(a) === text(b);
};
const byId = ([a]: [string, unknown], [b]: [string, unknown]) => (a < b ? -1 : 1);

/**
 * Looks once more at everything a decision rests on that a poll can move without
 * a decision, with publication held off: the states readers keep, those that were
 * not there before included, each against the reader the target has for it, and where
 * the sites lie that say what a feed serves.
 */
async function assertStillDecided(
  tx: postgres.TransactionSql,
  basis: Basis,
  prepared: Prepared,
): Promise<void> {
  const [unreadable] = unreadableStates(await readKeptStates(tx), prepared);
  if (unreadable !== undefined) {
    throw new StaleRevisionError(`${unreadable.message}: preview the change again`);
  }
  const { standings } = basis;
  if (standings === undefined || standings.size === 0) return;
  const now = await readStandings(tx, [...standings.keys()]);
  const moved = [...standings].find(([id, { places }]) => now.get(id)?.places !== places);
  if (moved !== undefined) {
    throw new StaleRevisionError(
      `where ${moved[0]} measures is known by now: preview the change again`,
    );
  }
}
