import type { RevisionedClass } from "./db/record-schema.js";
import { EVIDENCE, NOT_ERASED, withEvidence } from "./db/records.js";
import { carriedClause, selectionSettled } from "./live-rows.js";
import type { QueryRunner } from "./query-runner.js";
import { ownOriginClause } from "./received.js";

/**
 * One of this instance's own records by its id, ended or past its deadline or
 * not, as the lists show it otherwise: undefined when there is none, when erased, when the
 * polls of its source no longer carry it at `at`, and when that source is read
 * from a peer.
 */
export async function readOwnRecord(
  db: QueryRunner,
  cls: RevisionedClass,
  id: string,
  at: Date,
): Promise<Record<string, unknown> | undefined> {
  const [row] = await db.execute<Record<string, unknown>[]>(
    `SELECT record${EVIDENCE[cls]} FROM conditions.${cls} t
      WHERE t.id = $1 AND ${NOT_ERASED} AND ${carriedClause(cls, "t", "$2")} AND ${ownOriginClause("t")}
        AND ${selectionSettled("t")}`,
    [id, at.toISOString()],
  );
  return row === undefined ? undefined : withEvidence(row);
}
