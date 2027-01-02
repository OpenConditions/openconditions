import type { DecisionOutcome } from "@openconditions/core/server";
import type postgres from "postgres";

type Sql = postgres.Sql | postgres.TransactionSql;

export class RequestConflict extends Error {
  constructor() {
    super(
      "This attempt cannot be repeated. Look up the original decision and check the current state.",
    );
  }
}

/**
 * Claim a name before doing work, including any provider call. Another listener
 * or a replacement process may replay a matching decision, never start over
 * when the first outcome is unknown. A decision alone proves no input binding.
 */
export async function claimRequest(sql: Sql, name: string, fingerprint: string) {
  const claimed = await sql`
    INSERT INTO conditions.instance_request (name, fingerprint)
    SELECT ${name}, ${fingerprint}
     WHERE NOT EXISTS (SELECT 1 FROM conditions.instance_decision WHERE request = ${name})
    ON CONFLICT DO NOTHING`;
  if (claimed.count === 1) return undefined;
  await checkRequest(sql, name, fingerprint);
  const previous = await findRequest(sql, name);
  if (!previous || pendingActivation(previous)) throw new RequestConflict();
  return previous;
}

export async function checkRequest(sql: Sql, name: string, fingerprint: string) {
  const [match] = await sql`
    SELECT 1 FROM conditions.instance_request WHERE name = ${name} AND fingerprint = ${fingerprint}`;
  if (!match) throw new RequestConflict();
}

/** Who takes a decision, and why: what the audit record says of it. */
export interface Actor {
  /** `cli:<user>`, `api:<account>`, `image:<release>`, `publisher:<name>`. */
  actor: string;
  reason: string;
  /** What whoever asks calls this attempt, by which they look it up when its answer was lost. */
  request?: string | undefined;
}

/** One decision about the instance as it is kept. */
export interface Decision extends Actor {
  id: number;
  at: string;
  action: string;
  /** The revision it was made against. */
  baseRevision: number;
  /** The revision it is in force from; absent where it changed nothing. */
  revision?: number;
  /** What was decided on, by the preview's digest. */
  preview?: string;
  outcome: DecisionOutcome;
  /** What was reviewed: the change and what it came to, without a secret. */
  review: unknown;
  /** What came of it, for whoever asks again. */
  result: unknown;
}

/** The reduction is final even when its activation still has no outcome. */
export function pendingActivation(decision: Decision): boolean {
  const result = decision.result as { blockers?: { code: string }[] };
  return (
    decision.outcome === "restricted" && !!result.blockers?.some(({ code }) => code === "undecided")
  );
}

const text = (value: string) => value.slice(0, 1_000);

/**
 * Records a decision, or completes the record of `opened`: the same decision
 * as far as it was in force before the rest of it was made. Once it is
 * committed as a whole its record never changes again.
 */
export async function recordDecision(
  sql: Sql,
  { binding, ...decision }: Omit<Decision, "id" | "at"> & { binding?: string },
  opened?: Decision,
): Promise<Decision> {
  const { actor, reason, action, baseRevision, revision, preview, request, outcome } = decision;
  if (opened !== undefined) {
    const changed = await sql`
      UPDATE conditions.instance_decision
         SET revision = ${revision ?? null}, outcome = ${outcome},
             review = ${sql.json(decision.review as never)},
             result = ${sql.json(decision.result as never)}
       WHERE id = ${opened.id} AND outcome = 'restricted'
         AND result = ${sql.json(opened.result as never)}::jsonb`;
    if (changed.count !== 1) throw new RequestConflict();
    return { ...decision, id: opened.id, at: opened.at };
  }
  const [row] = await sql<{ id: string; at: Date }[]>`
    WITH bound AS (
      INSERT INTO conditions.instance_request (name, fingerprint)
      SELECT ${preview ?? null}::text, ${binding ?? null}::text
      WHERE ${binding !== undefined && outcome !== "refused"}
    )
    INSERT INTO conditions.instance_decision
      (actor, reason, action, base_revision, revision, preview, request, outcome, review, result)
    VALUES (${text(actor)}, ${text(reason)}, ${action}, ${baseRevision}, ${revision ?? null},
            ${preview ?? null}, ${request ?? null}, ${outcome}, ${sql.json(decision.review as never)},
            ${sql.json(decision.result as never)})
    RETURNING id, at`;
  if (row === undefined) throw new Error("the decision was not recorded");
  return { ...decision, id: Number(row.id), at: row.at.toISOString() };
}

interface DecisionRow {
  id: string;
  at: Date;
  actor: string;
  reason: string;
  action: string;
  base_revision: string;
  revision: string | null;
  preview: string | null;
  request: string | null;
  outcome: DecisionOutcome;
  review: unknown;
  result: unknown;
}

const decisionOf = (row: DecisionRow): Decision => ({
  id: Number(row.id),
  at: row.at.toISOString(),
  actor: row.actor,
  reason: row.reason,
  action: row.action,
  baseRevision: Number(row.base_revision),
  ...(row.revision === null ? {} : { revision: Number(row.revision) }),
  ...(row.preview === null ? {} : { preview: row.preview }),
  ...(row.request === null ? {} : { request: row.request }),
  outcome: row.outcome,
  review: row.review,
  result: row.result,
});

/** The last decisions, the newest first. */
export async function readDecisions(sql: Sql, limit = 20): Promise<Decision[]> {
  const rows = await sql<DecisionRow[]>`
    SELECT * FROM conditions.instance_decision ORDER BY id DESC LIMIT ${limit}`;
  return rows.map(decisionOf);
}

/** Whether anything of a decision is in force: it is never made again then. */
export const isInForce = ({ outcome }: Decision): boolean => outcome !== "refused";

/** Whether a decision was made on a change that leaves everything as it is. */
export const changedNothing = ({ result }: Decision): boolean =>
  (result as { unchanged?: boolean }).unchanged === true;

/** The decision an attempt came to, by the name its caller gave it; undefined while there is none. */
export async function findRequest(sql: Sql, request: string): Promise<Decision | undefined> {
  const [row] = await sql<DecisionRow[]>`
    SELECT * FROM conditions.instance_decision WHERE request = ${request}`;
  return row && decisionOf(row);
}

/** What became of what a preview showed: the decision that took effect, else the last attempt at it. */
export async function findDecision(sql: Sql, preview: string): Promise<Decision | undefined> {
  const [row] = await sql<DecisionRow[]>`
    SELECT * FROM conditions.instance_decision WHERE preview = ${preview}
     ORDER BY outcome <> 'refused' DESC, id DESC LIMIT 1`;
  return row && decisionOf(row);
}
