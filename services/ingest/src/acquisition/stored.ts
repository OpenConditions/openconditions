import type { FeedBlock } from "@openconditions/core/server";
import type { StandingPolicy } from "@openconditions/ingest-framework";
import {
  readSourceStandings,
  type SourceStanding,
  sourcesWithMaterial,
} from "@openconditions/storage";
import type postgres from "postgres";
import type { ReviewDescription } from "./review.js";

/**
 * What the database holds of the instance's decisions about its sources. Apart
 * from the plan that combines it with the catalogue, so that a denial depends
 * on no feed definition, reader or release that may be broken.
 */

type Sql = postgres.Sql | postgres.TransactionSql;

/** What the database holds of one source's approval; see the `source_approval` table. */
export interface Approval {
  epoch: number;
  /** The accepted fingerprint; null once the approval ended. */
  review: string | null;
  /** The description last accepted, as shown; empty for a source never approved. */
  reviewed: ReviewDescription;
  delegated: boolean;
  /** How the approved source is read; null for one never approved. */
  execution: string | null;
  /** Advances whenever that changes, back to an earlier one included. */
  generation: number;
  /** The timing new work is admitted under. */
  schedule: string | null;
  /** Why its work stands still although it is approved. */
  blocked: FeedBlock | null;
  /** The provider accounts whose credentials its work goes by. */
  accounts: readonly string[];
}

/** Where a source never approved starts from. */
export const NEVER_APPROVED: Approval = {
  epoch: 0,
  review: null,
  reviewed: {},
  delegated: false,
  execution: null,
  generation: 0,
  schedule: null,
  blocked: null,
  accounts: [],
};

/**
 * The generation an approval has as `after` where it was `before`. It advances
 * with every change of who works for the source, by which accounts, or how, and
 * with every block: work admitted before such a change is over for good, also once
 * the change is taken back. Every writer of approvals goes by this one rule.
 */
export function generationAfter(
  before: Approval,
  after: Pick<Approval, "delegated" | "execution" | "blocked" | "accounts">,
): number {
  const sameAccounts =
    before.accounts.length === after.accounts.length &&
    before.accounts.every((account) => after.accounts.includes(account));
  const goesOn =
    before.execution === after.execution &&
    before.delegated === after.delegated &&
    sameAccounts &&
    (after.blocked === null || before.blocked !== null);
  return before.generation + (goesOn ? 0 : 1);
}

/** What the database holds of the sources: what was approved, what is allowed, what is kept. */
export interface StoredState {
  approvals: ReadonlyMap<string, Approval>;
  policies: ReadonlyMap<string, SourceStanding>;
  /** Sources a peer speaks for here, by every id they are known by: nobody here fetches them. */
  received: ReadonlySet<string>;
  /** Sources never approved here of which records, readings or raw files are kept. */
  material: ReadonlySet<string>;
}

/** The state of an instance that never started. */
export const NO_STATE: StoredState = {
  approvals: new Map(),
  policies: new Map(),
  received: new Set(),
  material: new Set(),
};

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
      execution: string | null;
      generation: number;
      schedule: string | null;
      blocked: FeedBlock | null;
      accounts: string[];
    }[]
  >`SELECT source_id, epoch, review, reviewed, delegated, execution, generation, schedule, blocked,
           accounts
      FROM conditions.source_approval`;
  return new Map(rows.map(({ source_id, ...approval }) => [source_id, approval]));
}

/** Everything a decision about the instance's sources rests on. */
export async function readState(sql: Sql): Promise<StoredState> {
  const approvals = await readApprovals(sql);
  const [table] = await sql<{ found: boolean }[]>`
    SELECT to_regclass('conditions.source') IS NOT NULL AS found`;
  if (!table?.found) return { ...NO_STATE, approvals };
  const policies = await readSourceStandings(sql);
  const material = await sourcesWithMaterial(
    sql,
    [...policies.keys()].filter((id) => !approvals.has(id)),
  );
  const received = await sql<{ source_id: string }[]>`
    SELECT source_id FROM conditions.source_authority WHERE NOT conditions.source_is_own(source_id)`;
  return {
    approvals,
    policies,
    received: new Set(received.map(({ source_id }) => source_id)),
    material,
  };
}

/** The policy in force of each source, without when it changed. */
export const policiesOf = (stored: StoredState): Map<string, StandingPolicy> =>
  new Map([...stored.policies].map(([id, { policy }]) => [id, policy]));

export async function writeApprovals(
  tx: postgres.TransactionSql,
  changed: readonly (readonly [string, Approval])[],
): Promise<void> {
  // In id order, so two writers never wait for each other in a cycle.
  for (const [id, a] of [...changed].sort(([x], [y]) => (x < y ? -1 : 1))) {
    await tx`
      INSERT INTO conditions.source_approval
        (source_id, epoch, review, reviewed, delegated, execution, generation, schedule,
         blocked, accounts)
      VALUES (${id}, ${a.epoch}, ${a.review}, ${tx.json(a.reviewed as never)}, ${a.delegated},
              ${a.execution}, ${a.generation}, ${a.schedule}, ${a.blocked},
              ${[...a.accounts]}::text[])
      ON CONFLICT (source_id) DO UPDATE SET
        epoch = excluded.epoch, review = excluded.review, reviewed = excluded.reviewed,
        delegated = excluded.delegated, execution = excluded.execution,
        generation = excluded.generation, schedule = excluded.schedule,
        blocked = excluded.blocked, accounts = excluded.accounts, updated_at = now()`;
  }
}
