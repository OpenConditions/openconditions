import { syncSourcesIn } from "@openconditions/storage";
import type postgres from "postgres";
import { claimFeedsFor, IngestClaimConflict } from "../claims.js";
import { catalogueSources } from "../sources.js";
import { type AcquisitionPlan, type Approval, nextApprovals, planAcquisition } from "./plan.js";
import { type ReviewDescription, reviewOf } from "./review.js";
import { FEEDS, type Selection, WORKER_FEEDS } from "./selection.js";

type Sql = postgres.Sql | postgres.TransactionSql;

/** Every stored approval by source; none before the table exists. */
export async function readApprovals(sql: Sql): Promise<Map<string, Approval>> {
  const [table] = await sql<{ found: boolean }[]>`
    SELECT to_regclass('conditions.source_approval') IS NOT NULL AS found`;
  if (!table?.found) return new Map();
  const rows = await sql<
    {
      source_id: string;
      epoch: number;
      review: string | null;
      reviewed: ReviewDescription;
      delegated: boolean;
    }[]
  >`SELECT source_id, epoch, review, reviewed, delegated FROM conditions.source_approval`;
  return new Map(
    rows.map(({ source_id, epoch, review, reviewed, delegated }) => [
      source_id,
      { epoch, review, reviewed, delegated },
    ]),
  );
}

/** The approvals of `next` that `stored` does not hold as they are. */
function changedApprovals(
  stored: ReadonlyMap<string, Approval>,
  next: ReadonlyMap<string, Approval>,
): [string, Approval][] {
  return [...next].filter(([id, approval]) => {
    const prior = stored.get(id);
    return (
      prior?.epoch !== approval.epoch ||
      prior.review !== approval.review ||
      prior.delegated !== approval.delegated
    );
  });
}

/** The plan `selection` comes to over the stored approvals, and whether committing it changes any. */
export async function previewAcquisition(
  sql: Sql,
  selection: Selection,
): Promise<{ plan: AcquisitionPlan; changes: number }> {
  const stored = await readApprovals(sql);
  const next = nextApprovals(selection, stored);
  return {
    plan: planAcquisition(selection, next),
    changes: changedApprovals(stored, next).length,
  };
}

/**
 * The primary's start: syncs the catalogue's sources and commits what is
 * approved under it in one transaction, and returns the plan that follows.
 * Run again under the same configuration it changes nothing. Throws, leaving
 * the catalogue and the approvals as they were, when an approval another
 * running process polls under would change, or when `expected`, the authority
 * a rolling replacement was admitted with, no longer is what this comes to.
 */
export async function commitAcquisition(
  sql: postgres.Sql,
  selection: Selection,
  expected?: string,
): Promise<AcquisitionPlan> {
  return sql.begin(async (tx) => {
    await syncSourcesIn(tx, catalogueSources(selection.catalog));
    const stored = await readApprovals(tx);
    const next = nextApprovals(selection, stored);
    const plan = planAcquisition(selection, next);
    if (expected !== undefined && plan.authority !== expected) {
      throw new Error("the feed approvals changed during ingest handover; use a stop-first start");
    }
    const changed = changedApprovals(stored, next);
    // Taken until the commit, so no worker starts on an approval as it ends.
    const held = await claimFeedsFor(
      tx,
      changed.filter(([id]) => stored.get(id)?.review != null).map(([id]) => id),
    );
    if (held.other.length > 0) {
      throw new IngestClaimConflict(
        `another ingest process still polls ${held.other.join(", ")}, whose approval or assignment changes; stop it first`,
      );
    }
    for (const [id, { epoch, review, reviewed, delegated }] of changed) {
      await tx`
        INSERT INTO conditions.source_approval (source_id, epoch, review, reviewed, delegated)
        VALUES (${id}, ${epoch}, ${review}, ${tx.json(reviewed as never)}, ${delegated})
        ON CONFLICT (source_id) DO UPDATE SET
          epoch = excluded.epoch, review = excluded.review, reviewed = excluded.reviewed,
          delegated = excluded.delegated, updated_at = now()`;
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
  const stored = await readApprovals(sql);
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
