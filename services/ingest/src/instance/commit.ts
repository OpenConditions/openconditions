import { isDeepStrictEqual } from "node:util";
import type { PolicyTransition } from "@openconditions/ingest-framework";
import {
  advanceInstanceRevision,
  applySourcePolicies,
  lockInstanceRevision,
  StaleRevisionError,
  syncSourcesIn,
} from "@openconditions/storage";
import type postgres from "postgres";
import { changedOnlyPacing, executionDigest } from "../acquisition/execution.js";
import { movedApprovals, movedPolicies } from "../acquisition/plan.js";
import {
  type Approval,
  generationAfter,
  NEVER_APPROVED,
  readApprovals,
  writeApprovals,
} from "../acquisition/stored.js";
import { knownCommit } from "../authority/known-commit.js";
import { queueRemoval } from "../capacity/selection-cleanup.js";
import { dependenciesOf, retireChangedJobs } from "../releases/dependencies.js";
import { storedTrust, storeRelease } from "../releases/store.js";
import { decisionExpiry, readTrustRoot, verifiedOffers } from "../releases/trust.js";
import { catalogueSources } from "../sources.js";
import { type Basis, type InstanceContext, readKeptStates } from "./basis.js";
import { type Configuration, writeConfiguration } from "./configuration.js";
import { readStandings } from "./consumers.js";
import { type Actor, type Decision, recordDecision } from "./decisions.js";
import { configurationDifferences } from "./difference.js";
import { retainedInventory } from "./material.js";
import { type CheckedOwners, holdOwners } from "./preflight.js";
import { blocksAtOnce, isTrusted, type Prepared, unreadableStates } from "./preview.js";

/**
 * Holds the instance as `basis` found it until the transaction ends, or throws
 * {@link StaleRevisionError}: no other decision comes in between, and with the
 * approvals held no publication, admission or request of any feed either.
 * What a poll moves on by itself is read again after this.
 */
async function holdBasis(
  tx: postgres.TransactionSql,
  basis: Basis,
  owners?: CheckedOwners,
): Promise<void> {
  const { revision } = basis.revision;
  const now = await lockInstanceRevision(tx);
  if (now.revision !== revision) {
    throw new StaleRevisionError(
      `the instance is at revision ${now.revision}, not ${revision}: preview the change again`,
    );
  }
  if (owners?.size) await holdOwners(tx, owners);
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

/**
 * Replay signatures outside the write transaction. Under the instance lock,
 * check that the deployment root and the decision still match and that the
 * clock has not passed the signed deadline. A refresh can leave revision alone.
 */
async function publisherGuard(
  env: NodeJS.ProcessEnv,
  basis: Basis,
  { target: { release } }: Prepared,
  resuming = false,
) {
  const { voucher, manifest, digest } = release;
  if (voucher.origin !== "publisher" || (!resuming && basis.configuration.release === digest))
    return undefined;
  const root = await readTrustRoot(env);
  const offers = await verifiedOffers(env, basis.trust, voucher, root);
  const stale = () =>
    new StaleRevisionError("the publisher's decision changed or expired: preview the change again");
  if (!root || offers?.get(manifest.sequence)?.digest !== digest) throw stale();
  return async (tx: postgres.TransactionSql) => {
    const current = await storedTrust(tx);
    if (
      current.length !== basis.trust.length ||
      current.some(
        (row) => !basis.trust.find(({ name }) => name === row.name)?.data.equals(row.data),
      )
    )
      throw stale();
    if (!(await readTrustRoot(env))?.equals(root)) throw stale();
    const until = Math.min(
      decisionExpiry(current).getTime(),
      decisionExpiry(basis.trust).getTime(),
    );
    const [row] = await tx<
      { current: boolean }[]
    >`SELECT clock_timestamp() < ${new Date(until)} AS current`;
    if (!row?.current || Date.now() >= until) throw stale();
  };
}

/** What a commit records beside what it changes. */
export interface CommitRecord extends Actor {
  action: string;
  baseRevision: number;
  /** The digest of the preview that was decided on. */
  preview?: string;
  /** Keyed proof of the original apply inputs. Kept out of the decision response. */
  binding?: string;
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
  env: NodeJS.ProcessEnv = process.env,
): Promise<Decision | undefined> {
  const { stored, configuration: before, revision } = basis;
  const { next, configuration, preview, target } = prepared;
  const tightened = isTrusted(preview)
    ? new Map(movedPolicies(stored, next).filter(([, step]) => step.tightened))
    : new Map<string, PolicyTransition>();
  // A new declaration can tighten one use and restore another. Only the
  // restriction survives a failed trial. Restoration needs the final approval.
  if (next.restoring && tightened.has(next.restoring.id)) {
    tightened.set(next.restoring.id, next.restoring.restricted);
  }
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
      return tightened.has(id) && after
        ? [[id, { ...(prior ?? NEVER_APPROVED), ...gone, epoch: after.epoch }]]
        : [];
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
  const guard = tightened.size ? await publisherGuard(env, basis, prepared) : undefined;
  return knownCommit(sql, async (tx) => {
    await holdBasis(tx, basis);
    await applySourcePolicies(tx, tightened);
    await writeApprovals(tx, approvals);
    await writeConfiguration(tx, before, reduced);
    const advanced = await advanceInstanceRevision(tx, {
      expected: revision.revision,
      restricts: tightened.size > 0,
    });
    const decision = await recordDecision(tx, {
      ...record,
      revision: advanced,
      outcome: "restricted",
    });
    await guard?.(tx);
    return decision;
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
  ctx: Pick<InstanceContext, "sql" | "secretsKey" | "env">,
  basis: Basis,
  prepared: Prepared,
  record: CommitRecord,
  opened?: Decision,
  owners?: CheckedOwners,
  recheck?: (tx: postgres.TransactionSql) => Promise<void>,
): Promise<Decision | undefined> {
  const { stored, revision, configuration: before } = basis;
  const { next, configuration, target, selection } = prepared;
  const dependencies = dependenciesOf(target);
  // Resuming changes the recovery row even when no approval changes. The
  // installed publisher offer must still be valid at that point.
  const resuming = record.action === "resume";
  const guard = await publisherGuard(ctx.env, basis, prepared, resuming);
  return knownCommit(ctx.sql, async (tx) => {
    await holdBasis(tx, basis, owners);
    await assertStillDecided(tx, basis, prepared);
    await recheck?.(tx);
    const { release } = target;
    const replaced = before.release !== release.digest;
    if (replaced || basis.held.every(({ digest }) => digest !== release.digest)) {
      await storeRelease(tx, ctx.secretsKey, release, release.voucher, false);
    }
    await tx`
      UPDATE conditions.importer_release SET dependencies = d.parts
        FROM (SELECT ${tx.json(dependencies)}::jsonb AS parts) d
       WHERE digest = ${release.digest} AND dependencies IS DISTINCT FROM d.parts`;
    if (replaced) await retireChangedJobs(tx, basis.installed, target);
    const approvals = movedApprovals(stored, next);
    const policies = movedPolicies(stored, next);
    const { withdrewExtras } = await syncSourcesIn(
      tx,
      catalogueSources(selection.catalog),
      next.policies,
    );
    await writeApprovals(tx, approvals);
    const previous = new Map(prepared.before?.catalog.feeds.map((feed) => [feed.id, feed]));
    let removing = false;
    for (const [id, approval] of approvals) {
      const feed = selection.reviewable.get(id)?.feed;
      if (approval.review === null || !feed) continue;
      const prior = previous.get(id);
      if (prior && changedOnlyPacing(prior, feed)) {
        // Move only the immediately preceding claim, including a spent or expired one.
        // Neither the attempt nor its original measurement time changes on approval.
        // An older one keeps its generation, so a feed resumed after a pause still gets a
        // new trial. Its reader is the same, and a 304 would leave it nothing to decode.
        await tx`UPDATE conditions.storage_qualification
          SET execution=${approval.execution},
              generation=CASE WHEN ${!approval.blocked} AND generation=${approval.generation - 1}
                THEN ${approval.generation} ELSE generation END
          WHERE source_id=${id} AND epoch=${approval.epoch}
            AND role=${approval.delegated ? "heavy" : "primary"}
            AND execution=${executionDigest(prior)}`;
      }
      if (!feed.outputs) continue;
      const had = stored.approvals.get(id)?.review ? prior?.outputs : undefined;
      if (had?.every((output) => feed.outputs?.includes(output))) continue;
      if (await queueRemoval(tx, feed)) removing = true;
    }
    const configured = { ...configuration, release: release.digest };
    await writeConfiguration(tx, before, {
      ...configured,
      previousRelease: replaced ? before.release : configuration.previousRelease,
    });
    const settled =
      !replaced &&
      !withdrewExtras &&
      approvals.length + policies.length === 0 &&
      configurationDifferences(before, configuration).length === 0;
    if (settled && !resuming) {
      const { revision: since } = opened ?? {};
      return since === undefined
        ? undefined
        : recordDecision(tx, { ...record, revision: since, outcome: "committed" }, opened);
    }
    const advanced = await advanceInstanceRevision(tx, {
      expected: revision.revision,
      // An archive started before removal cannot become a new export afterwards.
      restricts: removing || withdrewExtras || policies.some(([, step]) => step.tightened),
    });
    const decision = await recordDecision(
      tx,
      { ...record, revision: advanced, outcome: "committed" },
      opened,
    );
    await guard?.(tx);
    return decision;
  });
}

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
  const { restoring } = prepared.next;
  if (
    restoring &&
    (!basis.inventory ||
      !isDeepStrictEqual(basis.inventory, await retainedInventory(tx, restoring.id)))
  ) {
    throw new StaleRevisionError(
      `the scope of the retained material of ${restoring.id} changed: preview the change again`,
    );
  }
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
