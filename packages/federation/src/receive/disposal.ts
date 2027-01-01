import { sha256Hex } from "@openconditions/model";
import { advanceInstanceRevision, isLockTimeout } from "@openconditions/storage";
import type postgres from "postgres";

type Tx = postgres.TransactionSql;

/** Make the digests effective for reads and cache invalidation together.
 * The queue contains no record ids and belongs to no particular grant. */
export async function suppressReceived(tx: Tx, origin: string, ids: readonly string[]) {
  const revision = await advanceInstanceRevision(tx, { restricts: true });
  if (ids.length) {
    await tx`
      INSERT INTO conditions.peer_erasure (origin, revision, digests)
      VALUES (${origin}, ${revision}, ${ids.map(sha256Hex)}::text[])`;
  }
}

/** A data writer must not replace the record identifying a dependent
 * event while the old history is being discarded. Controls can continue. */
export class DisposalPending extends Error {
  constructor(readonly origin: string) {
    super("A peer erasure is being applied");
  }
}

type EventCursor = [string, string, string, string, string, string];
const FIRST_EVENT: EventCursor = ["0", "0", "0", "00000000-0000-0000-0000-000000000000", "0", "0"];

interface Work {
  origin: string;
  revision: string;
  digests: string[];
  /** Null starts a pass. [] finishes history and -1 finishes each identity scan. */
  after_event: EventCursor | [] | null;
  after_record: string | null;
  after_series: string | null;
}

type Counts = { events: number; members: number; records: number };

/** Walk the primary key, including obsolete history and dependency
 * generations. Limit the keys examined before reading any signed bodies. */
async function history(tx: Tx, work: Work, batch: number, counts: Counts) {
  const [grant, revision, dependency, epoch, version, ordinal] = work.after_event?.length
    ? work.after_event
    : FIRST_EVENT;
  const [row] = await tx<{ cursor: EventCursor | null; scanned: number; removed: number }[]>`
    WITH page AS MATERIALIZED (
      SELECT e.ctid AS place, grant_ref, history_revision, dependency_revision, epoch, version, ordinal,
             e.record_id, e.record
        FROM conditions.peer_event e
       WHERE grant_ref = ANY(ARRAY(SELECT ref FROM conditions.peer_grant WHERE origin = ${work.origin}))
         AND (grant_ref,history_revision,dependency_revision,epoch,version,ordinal) >
             (${grant}::bigint,${revision}::bigint,${dependency}::bigint,${epoch}::uuid,
              ${version}::bigint,${ordinal}::int)
       ORDER BY grant_ref,history_revision,dependency_revision,epoch,version,ordinal
       LIMIT ${batch}
    ), removed AS (
      DELETE FROM conditions.peer_event WHERE ctid = ANY(ARRAY(
        SELECT place FROM page
         WHERE conditions.peer_event_erased(${work.digests}::text[],${work.origin},record_id,record)))
      RETURNING 1
    )
    SELECT (SELECT count(*)::int FROM page) AS scanned, (SELECT count(*)::int FROM removed) AS removed,
      (SELECT ARRAY[grant_ref::text, history_revision::text, dependency_revision::text, epoch::text,
                    version::text, ordinal::text] FROM page
        ORDER BY grant_ref DESC,history_revision DESC,dependency_revision DESC,epoch DESC,version DESC,ordinal DESC
        LIMIT 1) AS cursor`;
  if (!row) throw new Error("Missing peer history scan");
  counts.events += row.removed;
  work.after_event = row.scanned < batch ? [] : row.cursor;
}

/** Membership fanout has its own cap. Never delete a shared body until
 * every membership has gone, and revisit a partially drained item first. */
async function current(tx: Tx, work: Work, batch: number, counts: Counts, reading: boolean) {
  const key = reading ? "after_series" : "after_record";
  const table = reading ? tx`conditions.peer_series` : tx`conditions.peer_record`;
  const erased = reading
    ? tx`conditions.peer_reading_erased(${work.digests}::text[],r.feature_id,r.template,d.reading)`
    : tx`conditions.peer_names_erased(${work.digests}::text[],r.record_id,r.record)`;
  const page = await tx<{ ref: string; class: string; erased: boolean }[]>`
    SELECT r.ref, ${reading ? tx`'observation'` : tx`r.class`} AS class, ${erased} AS erased
      FROM (SELECT * FROM ${table} WHERE origin = ${work.origin} AND ref > ${work[key] ?? "0"}
             ORDER BY ref LIMIT ${batch}) r
      ${reading ? tx`LEFT JOIN conditions.peer_reading d ON d.series = r.ref` : tx``}
     ORDER BY r.ref`;
  const targets = page.filter((r) => r.erased);
  let next = page.length < batch ? "-1" : (page.at(-1)?.ref ?? "-1");
  if (targets.length) {
    const refs = targets.map((r) => r.ref);
    const members = await tx`
      DELETE FROM conditions.peer_member WHERE ctid = ANY(ARRAY(
        SELECT m.ctid FROM conditions.peer_member m
         WHERE m.item = ANY(${refs}::bigint[]) AND m.class = ANY(${[...new Set(targets.map((r) => r.class))]}::text[])
         LIMIT ${batch}))`;
    counts.members += members.count;
    const gone = await tx<{ ref: string }[]>`
      DELETE FROM ${table} r WHERE ref = ANY(${refs}::bigint[]) AND NOT EXISTS (
        SELECT FROM conditions.peer_member m
         WHERE m.item = r.ref AND m.class = ${reading ? tx`'observation'` : tx`r.class`})
      RETURNING ref`;
    counts.records += gone.length;
    const deleted = new Set(gone.map((r) => r.ref));
    const remaining = refs.find((ref) => !deleted.has(ref));
    if (remaining !== undefined) next = String(BigInt(remaining) - 1n);
  }
  work[key] = next;
}

/** One short transaction, without the instance, grant or global erasure
 * locks. The job survives restart, grant replacement and loss of trust.
 * A queued peer never takes another peer's turn while its work is locked. */
export async function disposeBatch(
  sql: postgres.Sql,
  origin?: string,
  { batch = 1000, join = false }: { batch?: number; join?: boolean } = {},
) {
  if (!Number.isSafeInteger(batch) || batch < 1) throw new RangeError("Invalid disposal batch");
  const run = sql.begin(async (tx) => {
    // A data page can arrive while a different worker owns this job.
    // Let small concurrent removals finish, but never hold up the rest
    // of a mixed push behind a stalled disposal.
    if (join) await tx`SET LOCAL lock_timeout='250ms'`;
    const [work] = await tx<Work[]>`
      SELECT w.* FROM conditions.peer_erasure w
       WHERE (${origin ?? null}::text IS NULL OR w.origin = ${origin ?? null})
         AND NOT EXISTS (SELECT FROM conditions.peer_erasure prior
                          WHERE prior.origin = w.origin AND prior.revision < w.revision)
       ORDER BY last_turn, revision LIMIT 1 FOR UPDATE OF w ${join ? tx`` : tx`SKIP LOCKED`}`;
    if (!work) return;
    const counts = { events: 0, members: 0, records: 0 };
    if (work.after_event?.length !== 0) await history(tx, work, batch, counts);
    if (work.after_event?.length === 0 && work.after_record !== "-1")
      await current(tx, work, batch, counts, false);
    const left = batch - Math.max(counts.records, counts.members);
    if (left > 0 && work.after_record === "-1" && work.after_series !== "-1")
      await current(tx, work, left, counts, true);
    if (work.after_series === "-1") {
      await tx`DELETE FROM conditions.peer_erasure WHERE origin=${work.origin} AND revision=${work.revision}`;
    } else {
      await tx`UPDATE conditions.peer_erasure
          SET after_event=${tx.json(work.after_event)}, after_record=${work.after_record},
              after_series=${work.after_series}, last_turn=clock_timestamp()
        WHERE origin=${work.origin} AND revision=${work.revision}`;
    }
    return counts;
  });
  return run.catch((error: unknown) => {
    if (join && isLockTimeout(error)) return;
    throw error;
  });
}
