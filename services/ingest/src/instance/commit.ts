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
  type StoredState,
  writeApprovals,
} from "../acquisition/stored.js";
import { storeRelease } from "../releases/store.js";
import { catalogueSources } from "../sources.js";
import { type Basis, type InstanceContext, readKeptStates } from "./basis.js";
import { type Configuration, writeConfiguration } from "./configuration.js";
import { type Actor, type Decision, recordDecision } from "./decisions.js";
import { blocksAtOnce, isTrusted, type Prepared } from "./preview.js";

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

/** Locks the instance and throws {@link StaleRevisionError} unless it stands where `revision` says. */
async function lockAt(tx: postgres.TransactionSql, revision: number): Promise<void> {
  const now = await lockInstanceRevision(tx);
  if (now.revision !== revision) {
    throw new StaleRevisionError(
      `the instance is at revision ${now.revision}, not ${revision}: preview the change again`,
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
  const { stored, configuration: before } = basis;
  const { revision } = basis.revision;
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
  return sql.begin(async (tx) => {
    await lockAt(tx, revision);
    await applySourcePolicies(tx, tightened);
    await writeApprovals(tx, approvals);
    await writeConfiguration(tx, before, reduced);
    const advanced = await advanceInstanceRevision(tx, {
      expected: revision,
      restricts: tightened.size > 0,
    });
    return recordDecision(tx, { ...record, revision: advanced, outcome: "restricted" });
  }) as Promise<Decision>;
}

/**
 * Puts a prepared change in force in one transaction: the release with its
 * content, the sources as its catalogue describes them, settings, approvals, the
 * next revision and the record of the decision, which completes that of what was
 * taken away for it (`opened`). Throws, leaving all of it as it
 * was, when the instance moved on since the basis was read, or a state the
 * target could read has been replaced by one it cannot. Returns undefined when there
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
  return ctx.sql.begin(async (tx) => {
    await lockAt(tx, revision.revision);
    await assertStatesReadable(tx, basis, prepared);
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
  }) as Promise<Decision | undefined>;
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

/** A poll may have moved a state on since the change was prepared: it is looked at once more. */
async function assertStatesReadable(
  tx: postgres.TransactionSql,
  basis: Basis,
  { preview }: Prepared,
): Promise<void> {
  if (preview.release === undefined) return;
  const known = new Map(basis.kept.map(({ sourceId, version }) => [sourceId, version]));
  const moved = (await readKeptStates(tx)).find(
    ({ sourceId, version }) => known.has(sourceId) && known.get(sourceId) !== version,
  );
  if (moved !== undefined) {
    throw new StaleRevisionError(
      `the state of ${moved.sourceId} is in version ${moved.version} by now: preview the change again`,
    );
  }
}
