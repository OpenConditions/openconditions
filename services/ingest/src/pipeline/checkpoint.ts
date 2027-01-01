import type { Facts } from "@openconditions/importer-contract";
import type { CatalogFeed } from "@openconditions/ingest-framework";
import { openSourcePublication, type SourcePublication } from "@openconditions/storage";
import type postgres from "postgres";
import type { AttemptTerminal } from "../authority/permit.js";
import { type DecodeResult, decode, type HeldState } from "../importers/decode.js";
import { importers as sharedImporters } from "../importers/installed.js";
import { type Acquired, acquire, type OperationPort } from "../importers/plan.js";
import type { ImporterRunner } from "../importers/runner.js";
import { WorkTurn } from "../importers/work-turn.js";
import type { PollAttempt, RunDeps } from "./run-types.js";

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
      data: Buffer;
    }[]
  >`SELECT version, revision::text, as_of, coverage, data FROM conditions.importer_checkpoint
     WHERE source_id = ${sourceId} AND scope = ${scope}`;
  return row && { ...row, asOf: new Date(row.as_of).toISOString() };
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
async function assertCurrent(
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
}

/**
 * Replaces a source's state within the transaction of the publication it
 * belongs to: only the very revision it was made from, and never by the state
 * of an earlier poll.
 */
async function advanceCheckpoint(
  tx: postgres.TransactionSql,
  sourceId: string,
  { base, version, data, asOf, coverage, importer }: NextCheckpoint,
): Promise<void> {
  const bytes = Buffer.from(data);
  const kept = tx.json(coverage as postgres.JSONValue);
  const stored =
    base === undefined
      ? await tx`
          INSERT INTO conditions.importer_checkpoint
            (source_id, scope, version, revision, as_of, coverage, importer, data)
          VALUES (${sourceId}, ${SOURCE_SCOPE}, ${version}, 1, ${asOf}, ${kept}, ${importer}, ${bytes})
          ON CONFLICT DO NOTHING`
      : await tx`
          UPDATE conditions.importer_checkpoint SET
            version = ${version}, revision = revision + 1, as_of = ${asOf}, coverage = ${kept},
            importer = ${importer}, data = ${bytes}
           WHERE source_id = ${sourceId} AND scope = ${SOURCE_SCOPE}
             AND revision = ${base.revision}::bigint AND as_of <= ${asOf}::timestamptz`;
  if (stored.count !== 1) {
    const now = await readCheckpoint(tx, sourceId);
    throw new CheckpointMoved(sourceId, base?.revision, now?.revision);
  }
}

/** One poll of a feed whose reader plans its requests and builds on a state. */
export interface CheckpointedPoll<T> {
  src: CatalogFeed;
  deps: Pick<RunDeps, "importers">;
  attempt: PollAttempt;
  /** The state the poll starts from. */
  held: Checkpoint | undefined;
  facts: Facts;
  port: OperationPort;
  signal: AbortSignal;
  /**
   * Holds what the reader made of the answers against what the service knows
   * itself, before anything is written; returns the coverage they establish.
   */
  check(
    decoded: DecodeResult & { state: { version: number; data: Uint8Array } },
    acquired: Acquired,
  ): Record<string, unknown>;
  /** Writes the publication and the source's status within the transaction it is given. */
  publish(
    publication: SourcePublication,
    decoded: DecodeResult,
    acquired: Acquired,
  ): Promise<{ result: T; terminal: AttemptTerminal }>;
}

/**
 * Acquires and decodes the poll outside any transaction, then commits its
 * records, its state and the end of its attempt together. Whatever fails on
 * the way leaves the state as it was, and the next poll starts from it again.
 */
export async function runCheckpointed<T>(poll: CheckpointedPoll<T>): Promise<T> {
  const { src, deps, held, facts, port, signal } = poll;
  const importers = deps.importers ?? sharedImporters();
  const state = held ? { state: held } : {};
  const acquired = await acquire(importers, { feed: src, facts, port, signal, ...state });
  const turn = new WorkTurn(src.id);
  try {
    return await commitDecoded(poll, acquired, turn, importers);
  } finally {
    turn.end();
  }
}

async function commitDecoded<T>(
  poll: CheckpointedPoll<T>,
  acquired: Acquired,
  turn: WorkTurn,
  importers: ImporterRunner,
): Promise<T> {
  const { src, attempt, held, facts, signal } = poll;
  const decoded = await decode(importers, {
    feed: src,
    mode: "full",
    facts,
    acquired,
    signal,
    turn,
    ...(held ? { state: held } : {}),
  });
  signal.throwIfAborted();
  const { state: next } = decoded;
  if (next === undefined) throw new Error(`${src.id}: its reader proposed no state`);
  const coverage = poll.check({ ...decoded, state: next }, acquired);
  let result: T | undefined;
  await attempt.close(async (tx) => {
    const publication = await openSourcePublication(tx, [src.id]);
    await assertCurrent(tx, src.id, held);
    signal.throwIfAborted();
    const published = await poll.publish(publication, decoded, acquired);
    await advanceCheckpoint(tx, src.id, {
      base: held,
      ...next,
      asOf: attempt.at,
      coverage,
      importer: acquired.importer.digest,
    });
    signal.throwIfAborted();
    result = published.result;
    return published.terminal;
  });
  return result as T;
}
