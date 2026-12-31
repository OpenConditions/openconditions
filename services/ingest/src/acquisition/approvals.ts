import { sameHold } from "@openconditions/ingest-framework";
import {
  advanceInstanceRevision,
  applySourcePolicies,
  lockInstanceRevision,
  syncSourcesIn,
} from "@openconditions/storage";
import type postgres from "postgres";
import { claimFeedsFor, IngestClaimConflict } from "../claims.js";
import { catalogueSources } from "../sources.js";
import { FEEDS, WORKER_FEEDS } from "./names.js";
import {
  type AcquisitionPlan,
  type NextState,
  nextState,
  planAcquisition,
  standingPolicies,
} from "./plan.js";
import { reviewOf } from "./review.js";
import type { Selection } from "./selection.js";
import {
  type Approval,
  policiesOf,
  readState,
  type StoredState,
  writeApprovals,
} from "./stored.js";

type Sql = postgres.Sql | postgres.TransactionSql;

/** The approvals of `next` that `stored` does not hold as they are. */
function changedApprovals(stored: StoredState, next: NextState): [string, Approval][] {
  return [...next.approvals].filter(([id, approval]) => {
    const prior = stored.approvals.get(id);
    return (
      prior?.epoch !== approval.epoch ||
      prior.review !== approval.review ||
      prior.delegated !== approval.delegated
    );
  });
}

/** The sources whose policy or hold `next` moves, new ones left out. */
const changedPolicies = (stored: StoredState, next: NextState) =>
  [...next.policies].filter(
    ([id, { changed, policy }]) =>
      stored.policies.has(id) &&
      (changed || !sameHold(policy.hold, stored.policies.get(id)?.policy.hold)),
  );

const planOf = (selection: Selection, stored: StoredState, next: NextState) =>
  planAcquisition(selection, next.approvals, standingPolicies(stored, next));

/** The plan `selection` comes to over the stored state, and how many decisions committing it changes. */
export async function previewAcquisition(
  sql: Sql,
  selection: Selection,
): Promise<{ plan: AcquisitionPlan; changes: number }> {
  const stored = await readState(sql);
  const next = nextState(selection, stored);
  return {
    plan: planOf(selection, stored, next),
    changes: changedApprovals(stored, next).length + changedPolicies(stored, next).length,
  };
}

/**
 * The part of a start that only takes away: the policies the catalogue
 * tightened, each with the end of its source's approval. It commits on its
 * own, before anything that can fail or be refused, so a restriction holds
 * whatever becomes of the rest, and it waits for no other process.
 */
export async function commitRestrictions(
  sql: postgres.Sql,
  selection: Selection,
): Promise<string[]> {
  return sql.begin(async (tx) => {
    await lockInstanceRevision(tx);
    const stored = await readState(tx);
    const next = nextState(selection, stored);
    const tightened = new Map(
      changedPolicies(stored, next).filter(([, { tightened }]) => tightened),
    );
    if (tightened.size === 0) return [];
    await advanceInstanceRevision(tx, { restricts: true });
    await applySourcePolicies(tx, tightened);
    await writeApprovals(
      tx,
      changedApprovals(stored, next)
        .filter(([id]) => tightened.has(id))
        .map(([id, approval]) => [id, { ...approval, review: null, delegated: false }]),
    );
    return [...tightened.keys()].sort();
  }) as Promise<string[]>;
}

/**
 * The primary's start: puts what the catalogue tightened in force
 * ({@link commitRestrictions}), then syncs its sources and commits what is
 * approved under it in one transaction, and returns the plan that follows.
 * Run again under the same configuration it changes nothing. Throws, leaving
 * all but the restrictions as it was, when an approval another
 * running process polls under would change, or when `expected`, the authority
 * a rolling replacement was admitted with, no longer is what this comes to.
 */
export async function commitAcquisition(
  sql: postgres.Sql,
  selection: Selection,
  expected?: string,
): Promise<AcquisitionPlan> {
  await commitRestrictions(sql, selection);
  return sql.begin(async (tx) => {
    await lockInstanceRevision(tx);
    const stored = await readState(tx);
    const next = nextState(selection, stored);
    const plan = planOf(selection, stored, next);
    if (expected !== undefined && plan.authority !== expected) {
      throw new Error("the feed approvals changed during ingest handover; use a stop-first start");
    }
    const changed = changedApprovals(stored, next);
    // Taken until the commit, so no worker starts on an approval as it ends.
    const held = await claimFeedsFor(
      tx,
      changed.filter(([id]) => stored.approvals.get(id)?.review != null).map(([id]) => id),
    );
    if (held.other.length > 0) {
      throw new IngestClaimConflict(
        `another ingest process still polls ${held.other.join(", ")}, whose approval or assignment changes; stop it first`,
      );
    }
    await syncSourcesIn(tx, catalogueSources(selection.catalog), next.policies);
    await writeApprovals(tx, changed);
    const policies = changedPolicies(stored, next);
    if (changed.length + policies.length > 0) {
      await advanceInstanceRevision(tx, {
        restricts: policies.some(([, { tightened }]) => tightened),
      });
    }
    return plan;
  }) as Promise<AcquisitionPlan>;
}

/**
 * The worker's start: its plan, after checking that the primary committed
 * exactly the feeds and reviews this process was given. It never writes an
 * approval. Call it holding the claims of the feeds, so the primary cannot
 * change one in between. A feed both sides hold back for review is left out;
 * the rest go on.
 */
export async function verifyDelegation(
  sql: Sql,
  selection: Selection,
  expected?: string,
): Promise<AcquisitionPlan> {
  const state = await readState(sql);
  const stored = state.approvals;
  const stale = [...stored]
    .filter(([id, { review, epoch, delegated }]) => {
      if (review === null || !delegated) return false;
      const requested = selection.requested.get(id);
      return !(
        selection.workerFeeds.has(id) &&
        selection.reviewable.get(id)?.fingerprint === review &&
        requested?.review === reviewOf(epoch, review)
      );
    })
    .map(([id]) => id);
  const uncommitted = [...selection.workerFeeds].filter((id) => {
    const candidate = selection.reviewable.get(id);
    const review = selection.requested.get(id)?.review;
    const approval = stored.get(id);
    if (!candidate || review === undefined) return false;
    if (approval?.review != null) return !approval.delegated;
    // The primary leaves a held feed out as well, until its entry covers what is retained.
    if (state.policies.get(id)?.policy.hold && !selection.requested.get(id)?.retained) return false;
    return review === reviewOf(approval?.epoch ?? 0, candidate.fingerprint);
  });
  if (stale.length > 0 || uncommitted.length > 0) {
    throw new Error(
      `this worker's feeds differ from what the primary approved (${[...stale, ...uncommitted].sort().join(", ")}): ` +
        `give both processes the same ${FEEDS} and ${WORKER_FEEDS}, and start the primary first`,
    );
  }
  const plan = planAcquisition(
    selection,
    // As the primary committed them: this process decides nothing.
    new Map([...stored].map(([id, a]) => [id, a.delegated ? a : { ...a, review: null }])),
    policiesOf(state),
  );
  if (expected !== undefined && plan.authority !== expected) {
    throw new Error("the feed approvals changed during ingest handover; use a stop-first start");
  }
  return plan;
}

/** Which of `ids` a running process has claimed. */
export async function claimedFeeds(sql: Sql, ids: readonly string[]): Promise<Set<string>> {
  if (ids.length === 0) return new Set();
  const rows = await sql<{ id: string }[]>`
    SELECT s.id FROM unnest(${[...ids]}::text[]) AS s(id)
     WHERE EXISTS (
       SELECT 1 FROM pg_locks l
        WHERE l.locktype = 'advisory' AND l.granted AND l.objsubid = 2
          AND l.database = (SELECT oid FROM pg_database WHERE datname = current_database())
          AND l.classid = (hashtext('openconditions-feed')::bigint & 4294967295)::text::oid
          AND l.objid = (hashtext(s.id)::bigint & 4294967295)::text::oid)`;
  return new Set(rows.map((r) => r.id));
}
