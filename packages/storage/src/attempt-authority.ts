import type postgres from "postgres";

/**
 * What a piece of work `a` (a `source_poll_attempt` row) rests on, each as a
 * condition of its own. Whoever acts on them locks what they read first
 * (`lock-order.ts` of the ingest service).
 */

/** The lease it was admitted under still runs. */
export const ATTEMPT_ROLE_HELD = `EXISTS (
  SELECT 1 FROM conditions.ingest_role_lease l
   WHERE l.role = a.role AND l.incarnation = a.incarnation
     AND l.released_at IS NULL AND l.expires_at > clock_timestamp())`;

/**
 * This instance collects the source itself: no peer was chosen for it. Every
 * request and every effect asks; a switch of its origin also ends the work
 * there is ({@link endDirectWork}), so none goes on after a switch back.
 */
const COLLECTED_HERE = "conditions.source_is_own(a.source)";

/**
 * The source may be worked for, as it was decided when the work was admitted. A
 * poll, a cell and a baseline rest on its approval: none goes on for a source that
 * is blocked, a baseline is the primary's whoever polls the source, and any
 * other work belongs to the role the source is assigned to. A command an operator
 * runs rests on its own attempt, which a restriction closes, and on what is denied
 * of the source now. A job of the service's own is of no source.
 * A restored instance must wait for the operator even for those jobs.
 */
export const ATTEMPT_PERMITTED = `(NOT conditions.instance_is_held() AND CASE a.purpose
  WHEN 'auxiliary' THEN true
  WHEN 'operator' THEN ${COLLECTED_HERE} AND NOT EXISTS (
    SELECT 1 FROM conditions.source s
     WHERE s.id = a.source AND s.effective_policy -> 'denied' ? 'display')
  ELSE ${COLLECTED_HERE} AND EXISTS (
    SELECT 1 FROM conditions.source_approval p
     WHERE p.source_id = a.source AND p.review IS NOT NULL AND p.blocked IS NULL
       AND p.epoch = a.approval_epoch AND p.generation = a.generation
       AND (a.purpose = 'baseline' OR p.delegated = (a.role = 'heavy')))
  END)`;

/**
 * Whether the running attempt aliased `a` still has the authority it was
 * admitted under. One that has not neither sends nor stores anything more, so
 * it stands for no work of its source, whatever its row says.
 */
export const ATTEMPT_AUTHORIZED = `(${ATTEMPT_ROLE_HELD} AND ${ATTEMPT_PERMITTED})`;

/**
 * Ends what this instance does for `sourceIds` by its own approval, for good:
 * work admitted before sends and stores nothing more, also once the change that
 * called for it is undone. Within the transaction of that change, which holds the
 * instance's revision and advances it, so that every process plans anew.
 */
export async function endDirectWork(
  tx: postgres.TransactionSql,
  sourceIds: readonly string[],
): Promise<void> {
  const ids = [...sourceIds];
  await tx`SELECT 1 FROM conditions.source_approval WHERE source_id = ANY(${ids}::text[])
            ORDER BY source_id FOR UPDATE`;
  await tx`
    UPDATE conditions.source_approval SET generation = generation + 1, updated_at = now()
     WHERE source_id = ANY(${ids}::text[])`;
  await endManualWork(tx, ids);
}

/**
 * Takes back what an operator's command may do for `sourceIds`, or for every
 * source where none are named: closes its attempt, which is all its authority
 * there is. Like an approval, it does not come back with what it was taken for.
 */
export async function endManualWork(
  tx: postgres.TransactionSql,
  sourceIds?: readonly string[],
): Promise<void> {
  await tx`
    UPDATE conditions.source_poll_attempt
       SET outcome = 'superseded', finished_at = clock_timestamp(),
           error = 'a restriction ended it'
     WHERE purpose = 'operator' AND outcome = 'running'
       AND ${sourceIds === undefined ? tx`true` : tx`source = ANY(${[...sourceIds]}::text[])`}`;
}
