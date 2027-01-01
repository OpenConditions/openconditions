import { withoutRelations } from "@openconditions/core/server";
import { sha256Hex } from "@openconditions/model";
import { isLockTimeout } from "@openconditions/storage";
import type postgres from "postgres";

type Tx = postgres.TransactionSql;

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

/** What an erasure does to a stored body: delete it, or only take a relation out of it. */
type Effect = "gone" | "refers" | null;
type Body = Record<string, unknown>;

/** The bodies that only refer to an erased record, without the reference: the rest of what they say stands. */
function unrelated<T extends { why: Effect; record: Body | null }>(
  rows: readonly T[],
  { digests }: Work,
) {
  const erased = new Set(digests);
  const names = (id: unknown) => typeof id === "string" && erased.has(sha256Hex(id));
  return rows.flatMap((row) =>
    row.why === "refers" && row.record !== null
      ? [{ ...row, record: withoutRelations(row.record, names) }]
      : [],
  );
}

/** An event by its primary key, as the scan found it, with its body where that has to change. */
interface ScannedEvent {
  grant_ref: string;
  history_revision: string;
  dependency_revision: string;
  epoch: string;
  version: string;
  ordinal: number;
  why: Effect;
  record: Body | null;
}

/** Walk the primary key, including obsolete history and dependency
 * generations. Limit the keys examined before reading any bodies. */
async function history(tx: Tx, work: Work, batch: number, counts: Counts) {
  const [grant, revision, dependency, epoch, version, ordinal] = work.after_event?.length
    ? work.after_event
    : FIRST_EVENT;
  const page = await tx<ScannedEvent[]>`
    SELECT e.grant_ref::text, e.history_revision::text, e.dependency_revision::text, e.epoch::text,
           e.version::text, e.ordinal, w.why, CASE WHEN w.why = 'refers' THEN e.record END AS record
      FROM (
        SELECT * FROM conditions.peer_event
         WHERE grant_ref = ANY(ARRAY(SELECT ref FROM conditions.peer_grant WHERE origin = ${work.origin}))
           AND (grant_ref,history_revision,dependency_revision,epoch,version,ordinal) >
               (${grant}::bigint,${revision}::bigint,${dependency}::bigint,${epoch}::uuid,
                ${version}::bigint,${ordinal}::int)
         ORDER BY grant_ref,history_revision,dependency_revision,epoch,version,ordinal
         LIMIT ${batch}
      ) e CROSS JOIN LATERAL (SELECT CASE
        WHEN conditions.peer_event_gone(${work.digests}::text[],${work.origin},e.record_id,e.record) THEN 'gone'
        WHEN conditions.peer_refers_erased(${work.digests}::text[],e.record) THEN 'refers' END AS why) w
     ORDER BY e.grant_ref,e.history_revision,e.dependency_revision,e.epoch,e.version,e.ordinal`;
  const keys = tx`(grant_ref bigint, history_revision bigint, dependency_revision bigint, epoch uuid,
    version bigint, ordinal integer, record jsonb)
    WHERE e.grant_ref = p.grant_ref AND e.history_revision = p.history_revision
      AND e.dependency_revision = p.dependency_revision AND e.epoch = p.epoch
      AND e.version = p.version AND e.ordinal = p.ordinal`;
  const gone = page.filter((event) => event.why === "gone");
  if (gone.length) {
    const removed = await tx`
      DELETE FROM conditions.peer_event e
       USING jsonb_to_recordset(${JSON.stringify(gone)}::text::jsonb) AS p${keys}`;
    counts.events += removed.count;
  }
  const kept = unrelated(page, work);
  if (kept.length)
    await tx`
      UPDATE conditions.peer_event e SET record = p.record
        FROM jsonb_to_recordset(${JSON.stringify(kept)}::text::jsonb) AS p${keys}`;
  const last = page.at(-1);
  work.after_event =
    page.length < batch || last === undefined
      ? []
      : [
          last.grant_ref,
          last.history_revision,
          last.dependency_revision,
          last.epoch,
          last.version,
          String(last.ordinal),
        ];
}

/** Membership fanout has its own cap. Never delete a shared body until
 * every membership has gone, and revisit a partially drained item first. */
async function current(tx: Tx, work: Work, batch: number, counts: Counts, reading: boolean) {
  const key = reading ? "after_series" : "after_record";
  const table = reading ? tx`conditions.peer_series` : tx`conditions.peer_record`;
  const why = reading
    ? tx`CASE WHEN conditions.peer_reading_erased(${work.digests}::text[],r.feature_id,r.template,d.reading)
         THEN 'gone' END AS why, NULL::jsonb AS record`
    : tx`CASE WHEN conditions.peer_record_erased(${work.digests}::text[],r.record_id,r.record) THEN 'gone'
              WHEN conditions.peer_refers_erased(${work.digests}::text[],r.record) THEN 'refers' END AS why,
         CASE WHEN conditions.peer_refers_erased(${work.digests}::text[],r.record) THEN r.record END AS record`;
  const page = await tx<{ ref: string; class: string; why: Effect; record: Body | null }[]>`
    SELECT r.ref, ${reading ? tx`'observation'` : tx`r.class`} AS class, ${why}
      FROM (SELECT * FROM ${table} WHERE origin = ${work.origin} AND ref > ${work[key] ?? "0"}
             ORDER BY ref LIMIT ${batch}) r
      ${reading ? tx`LEFT JOIN conditions.peer_reading d ON d.series = r.ref` : tx``}
     ORDER BY r.ref`;
  // Its digest stays that of the body as it was sent, which the same version always has.
  const kept = unrelated(page, work);
  if (kept.length)
    await tx`
      UPDATE conditions.peer_record r SET record = p.record
        FROM jsonb_to_recordset(${JSON.stringify(kept)}::text::jsonb) AS p(ref bigint, record jsonb)
       WHERE r.ref = p.ref`;
  const targets = page.filter((r) => r.why === "gone");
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
