import type postgres from "postgres";
import type { HeldState } from "../importers/decode.js";

/** The scope of a state that covers a source whole. */
const SOURCE_SCOPE = "source";

/** A source's current state with what the service established of its coverage. */
export interface Checkpoint extends HeldState {
  coverage: Record<string, unknown>;
}

/** The state a source's next poll starts from; undefined before the first. */
export async function readCheckpoint(
  sql: postgres.Sql | postgres.TransactionSql,
  sourceId: string,
  scope = SOURCE_SCOPE,
): Promise<Checkpoint | undefined> {
  const [row] = await sql<
    {
      version: number;
      revision: string;
      as_of: Date;
      coverage: Record<string, unknown>;
      data: Buffer | null;
    }[]
  >`SELECT c.version, c.revision::text, c.as_of, c.coverage,
           CASE WHEN p.revision IS NULL THEN c.data END AS data
      FROM conditions.importer_checkpoint c
      LEFT JOIN conditions.checkpoint_purge p USING (source_id, scope, revision)
     WHERE c.source_id = ${sourceId} AND c.scope = ${scope}`;
  if (!row) return undefined;
  if (row.data === null)
    throw new Error(`${sourceId}: checkpoint documents are waiting for removal`);
  return { ...row, data: row.data, asOf: new Date(row.as_of).toISOString() };
}

/** The poll's state is no longer the source's: another publication replaced it meanwhile. */
class CheckpointMoved extends Error {
  constructor(sourceId: string, base: string | undefined, now: string | undefined) {
    super(
      `${sourceId}: the state read at revision ${base ?? "none"} is at ${now ?? "none"} now; ` +
        "nothing of the poll was stored",
    );
  }
}

/** Throws unless `base` is still the source's state, whose writer lock the caller holds. */
export async function assertCurrent(
  tx: postgres.TransactionSql,
  sourceId: string,
  base: Checkpoint | undefined,
): Promise<void> {
  const [now] = await tx<{ revision: string }[]>`
    SELECT revision::text FROM conditions.importer_checkpoint
     WHERE source_id = ${sourceId} AND scope = ${SOURCE_SCOPE}`;
  if (now?.revision !== base?.revision) {
    throw new CheckpointMoved(sourceId, base?.revision, now?.revision);
  }
}

/** A source's next state, checked and ready to replace the one it was made from. */
interface NextCheckpoint {
  base: Checkpoint | undefined;
  version: number;
  data: Uint8Array;
  asOf: string;
  coverage: Record<string, unknown>;
  importer: string;
  /** The member of its JSON that holds documents, if any does. */
  documents?: string | undefined;
}

/**
 * Replaces a source's state within the transaction of the publication it
 * belongs to: only the very revision it was made from, and never by the state
 * of an earlier poll.
 */
export async function advanceCheckpoint(
  tx: postgres.TransactionSql,
  sourceId: string,
  { base, version, data, asOf, coverage, importer, documents }: NextCheckpoint,
): Promise<void> {
  const bytes = Buffer.from(data);
  const kept = tx.json(coverage as postgres.JSONValue);
  const stored =
    base === undefined
      ? await tx`
          INSERT INTO conditions.importer_checkpoint
            (source_id, scope, version, revision, as_of, coverage, importer, data, documents)
          VALUES (${sourceId}, ${SOURCE_SCOPE}, ${version}, 1, ${asOf}, ${kept}, ${importer}, ${bytes},
                  ${documents ?? null})
          ON CONFLICT DO NOTHING`
      : await tx`
          UPDATE conditions.importer_checkpoint SET
            version = ${version}, revision = revision + 1, as_of = ${asOf}, coverage = ${kept},
            importer = ${importer}, data = ${bytes}, documents = ${documents ?? null}
           WHERE source_id = ${sourceId} AND scope = ${SOURCE_SCOPE}
             AND revision = ${base.revision}::bigint AND as_of <= ${asOf}::timestamptz`;
  if (stored.count !== 1) {
    const now = await readCheckpoint(tx, sourceId);
    throw new CheckpointMoved(sourceId, base?.revision, now?.revision);
  }
}
