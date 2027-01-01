import { sha256Hex } from "@openconditions/model";
import { advanceInstanceRevision, isLockTimeout } from "@openconditions/storage";
import type postgres from "postgres";
import { LAST_ORDINAL } from "../contract/messages.js";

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

/** An erased event by its primary key, as the scan found it. */
interface ErasedEvent {
  grant_ref: string;
  history_revision: string;
  dependency_revision: string;
  epoch: string;
  version: string;
  ordinal: number;
  class: string;
  received_at: Date;
  /** Null for one that stays. */
  why: "gone" | "refers" | null;
}

/** Walk the primary key, including obsolete history and dependency
 * generations. Limit the keys examined before reading any signed bodies. */
async function history(tx: Tx, work: Work, batch: number, counts: Counts) {
  const [grant, revision, dependency, epoch, version, ordinal] = work.after_event?.length
    ? work.after_event
    : FIRST_EVENT;
  const page = await tx<ErasedEvent[]>`
    SELECT e.grant_ref::text, e.history_revision::text, e.dependency_revision::text, e.epoch::text,
           e.version::text, e.ordinal, e.class, e.received_at,
           CASE WHEN NOT conditions.peer_event_erased(${work.digests}::text[],${work.origin},e.record_id,e.record)
                THEN NULL
                WHEN e.journalled_at < conditions.trusted_now() - interval '37 days'
                  OR conditions.peer_event_gone(${work.digests}::text[],${work.origin},e.record_id,e.record)
                THEN 'gone' ELSE 'refers' END AS why
      FROM (
        SELECT * FROM conditions.peer_event
         WHERE grant_ref = ANY(ARRAY(SELECT ref FROM conditions.peer_grant WHERE origin = ${work.origin}))
           AND (grant_ref,history_revision,dependency_revision,epoch,version,ordinal) >
               (${grant}::bigint,${revision}::bigint,${dependency}::bigint,${epoch}::uuid,
                ${version}::bigint,${ordinal}::int)
         ORDER BY grant_ref,history_revision,dependency_revision,epoch,version,ordinal
         LIMIT ${batch}
      ) e
     ORDER BY e.grant_ref,e.history_revision,e.dependency_revision,e.epoch,e.version,e.ordinal`;
  const erased = page.filter((event) => event.why !== null);
  await askAgain(
    tx,
    erased.filter((event) => event.why === "refers"),
  );
  if (erased.length) {
    const removed = await tx`
      DELETE FROM conditions.peer_event e
       USING jsonb_to_recordset(${JSON.stringify(erased)}::text::jsonb)
         AS p(grant_ref bigint, history_revision bigint, dependency_revision bigint, epoch uuid,
              version bigint, ordinal integer)
       WHERE e.grant_ref = p.grant_ref AND e.history_revision = p.history_revision
         AND e.dependency_revision = p.dependency_revision AND e.epoch = p.epoch
         AND e.version = p.version AND e.ordinal = p.ordinal`;
    counts.events += removed.count;
  }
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

/** An event whose body only referred to an erased record is still its
 * holder's. Its publisher tells it again at the same place, without the
 * reference. Note each place as a gap in the commit that drops the body, and
 * have the grant read its events again from before the first of them.
 * Takes the grants before any event is deleted, as whoever closes one does. */
async function askAgain(tx: Tx, events: readonly ErasedEvent[]) {
  if (!events.length) return;
  const refs = [...new Set(events.map((event) => event.grant_ref))];
  await tx`SELECT 1 FROM conditions.peer_grant WHERE ref = ANY(${refs}::bigint[]) ORDER BY ref FOR UPDATE`;
  // A history or a generation of references already given up is read anew anyway.
  await tx`
    WITH lost AS (
      SELECT e.*, CASE WHEN e.ordinal > 0 THEN e.version ELSE e.version - 1 END AS after_version,
             CASE WHEN e.ordinal > 0 THEN e.ordinal - 1 ELSE ${LAST_ORDINAL}::integer END AS after_ordinal
        FROM jsonb_to_recordset(${JSON.stringify(events)}::text::jsonb)
          AS e(grant_ref bigint, history_revision bigint, dependency_revision bigint, epoch uuid,
               version bigint, ordinal integer, class text, received_at timestamptz)
        JOIN conditions.peer_grant g ON g.ref = e.grant_ref AND g.epoch = e.epoch
         AND g.history_revision = e.history_revision
         AND e.dependency_revision IN (0, g.dependency_revision)
    ), noted AS (
      INSERT INTO conditions.peer_event_gap
        (grant_ref, history_revision, epoch, after_version, after_ordinal, through_version,
         through_ordinal, reason, class, noted_at)
      SELECT grant_ref, history_revision, epoch, after_version, after_ordinal, version,
             ordinal, 'refused', class, received_at FROM lost
      ON CONFLICT DO NOTHING
    )
    UPDATE conditions.peer_grant g
       SET event_version = f.after_version, event_ordinal = f.after_ordinal
      FROM (SELECT DISTINCT ON (grant_ref) grant_ref, after_version, after_ordinal FROM lost
             ORDER BY grant_ref, after_version, after_ordinal) f
     WHERE g.ref = f.grant_ref
       AND (g.event_version, g.event_ordinal) > (f.after_version, f.after_ordinal)`;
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
