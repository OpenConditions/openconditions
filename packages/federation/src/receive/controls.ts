import { ENDED_GRANT_TOLD_SEC, recordErasure } from "@openconditions/core/server";
import type { RecordClass } from "@openconditions/model";
import {
  advanceInstanceRevision,
  lockInstanceRevision,
  removeReceived,
} from "@openconditions/storage";
import type postgres from "postgres";
import type { ControlsPage, ControlsRequest } from "../contract/messages.js";
import { PROTOCOL_VERSION } from "../contract/selection.js";
import { PURGED_REASONS } from "./authority.js";
import { rememberPlaces } from "./erasures.js";
import {
  type HeldGrant,
  lockGrant,
  lockSourceGrants,
  type ReceiverContext,
  voidBaseline,
} from "./grants.js";
import { dropOrphans, later, lockErasures, lockReceived } from "./landing.js";

/**
 * Erasures a peer tells of, applied before anything else it sends. They bind
 * whatever became of the grant: a closed one, one whose source is read from
 * elsewhere now, and one whose rights are gone are still subject to them.
 */

type Tx = postgres.TransactionSql;

export function controlsRequest(ctx: ReceiverContext, grant: HeldGrant): ControlsRequest {
  return {
    type: "ControlsRequest",
    protocol: PROTOCOL_VERSION,
    origin: grant.origin,
    audience: ctx.localInstanceId,
    grant: grant.grant_id,
    epoch: grant.epoch,
    ...(grant.control_version === null || grant.control_ordinal === null
      ? {}
      : { after: { version: grant.control_version, ordinal: grant.control_ordinal } }),
  };
}

/** Where a peer erased a record: its place among the publisher's rows, and the version it was erased at. */
export interface ErasedPlace {
  class: RecordClass;
  position: number;
  version: number;
}

/**
 * A position may not have a known id yet, and a grant may have ended.
 * Remember each position independently of grant membership. Resolve all known
 * ids before deleting any bodies, including readings identified by series.
 * Takes the instance revision, source grants and erasure lock, in that order,
 * in the caller's transaction.
 */
export async function eraseAt(
  tx: Tx,
  grant: Pick<HeldGrant, "origin" | "source_id" | "epoch">,
  places: readonly ErasedPlace[],
  now: string,
): Promise<number> {
  if (!places.length) return 0;
  const fresh = await rememberPlaces(tx, grant, places, now);
  if (!fresh.length) return 0;
  const grants = await tx<{ ref: string }[]>`
    SELECT ref FROM conditions.peer_grant
     WHERE origin = ${grant.origin} AND source_id = ${grant.source_id} AND epoch = ${grant.epoch}`;
  const refs = grants.map((row) => Number(row.ref));
  const held = await tx<{ class: RecordClass; position: string; id: string }[]>`
    WITH p AS (SELECT * FROM jsonb_to_recordset(${JSON.stringify(fresh)}::text::jsonb) AS p(class text, position bigint)),
    members AS (
      SELECT p.*,m.item FROM p JOIN conditions.peer_member m
        ON m.grant_ref = ANY(${refs}::bigint[]) AND m.class = p.class AND m.position = p.position
    )
    SELECT m.class,m.position,r.record_id AS id FROM members m
      JOIN conditions.peer_record r ON r.class=m.class AND r.ref=m.item AND r.epoch=${grant.epoch}
    UNION
    SELECT m.class,m.position, conditions.observation_record(s.template,d.reading) ->> 'id'
      FROM members m JOIN conditions.peer_series s ON m.class='observation' AND s.ref=m.item
      JOIN conditions.peer_reading d ON d.series=s.ref AND d.epoch=${grant.epoch}
    UNION
    SELECT e.class,e.position,e.record_id FROM conditions.peer_event e
      JOIN p ON p.class=e.class AND p.position=e.position
     WHERE e.grant_ref=ANY(${refs}::bigint[]) AND e.epoch=${grant.epoch}`;
  const ids = [...new Set(held.map((row) => row.id))];
  for (const id of ids) await recordErasure(tx, id, now, grant.origin);
  const removed = await removeReceived(tx, ids, grant.origin);
  if (
    fresh.some(
      (p) =>
        p.class !== "observation" &&
        !held.some((h) => h.class === p.class && Number(h.position) === p.position),
    )
  ) {
    // No parent id to compare with a subject, derivation or relation. Re-read
    // this source from scratch. Drop possibly dependent historical bodies and
    // rewind their cursor, preserving independent cancellation history.
    for (const ref of refs) await voidBaseline(tx, ref, "erasure");
    await tx`WITH gone AS (
      DELETE FROM conditions.peer_event WHERE grant_ref=ANY(${refs}::bigint[])
        AND (record ? 'subject' OR record ? 'relations' OR record #> '{provenance,derivedFrom}' IS NOT NULL)
        RETURNING grant_ref
    ) UPDATE conditions.peer_grant SET event_version=NULL,event_ordinal=NULL
      WHERE ref IN (SELECT grant_ref FROM gone)`;
  }
  await advanceInstanceRevision(tx, { restricts: true });
  return removed.count;
}

export type ControlsLanded =
  | { status: "landed"; erased: number }
  | { status: "stale" }
  | { status: "malformed"; reason: string };

/** Applies one page of a grant's erasures and notes how far they were read, in one commit. */
export async function landControlsPage(
  ctx: ReceiverContext,
  grant: HeldGrant,
  request: ControlsRequest,
  page: ControlsPage,
): Promise<ControlsLanded> {
  for (const field of ["grant", "epoch", "origin", "audience"] as const) {
    if (page[field] !== request[field]) {
      return { status: "malformed", reason: `the page's ${field} is not the one asked for` };
    }
  }
  if (
    request.grant !== grant.grant_id ||
    request.epoch !== grant.epoch ||
    request.origin !== grant.origin ||
    request.audience !== ctx.localInstanceId ||
    (request.after?.version ?? null) !== grant.control_version ||
    (request.after?.ordinal ?? null) !== grant.control_ordinal
  )
    return { status: "stale" };
  let last = request.after;
  for (const control of page.controls) {
    if (last && !later(control.at, last))
      return { status: "malformed", reason: "erasures are out of order" };
    last = control.at;
  }
  if (last && later(last, page.through))
    return { status: "malformed", reason: "the cursor precedes an erasure" };
  const now = ctx.now();
  return ctx.sql.begin(async (tx): Promise<ControlsLanded> => {
    if (page.controls.length) await lockInstanceRevision(tx);
    await lockSourceGrants(tx, grant);
    const held = await lockGrant(tx, grant.ref);
    if (
      held?.grant_id !== grant.grant_id ||
      held.epoch !== grant.epoch ||
      held.control_version !== grant.control_version ||
      held.control_ordinal !== grant.control_ordinal
    ) {
      return { status: "stale" };
    }
    await lockErasures(tx);
    const erased = await eraseAt(
      tx,
      held,
      page.controls.map((c) => ({ class: c.class, position: c.position, version: c.at.version })),
      now,
    );
    await tx`
      UPDATE conditions.peer_grant
         SET control_version = ${page.through.version}, control_ordinal = ${page.through.ordinal}
       WHERE ref = ${held.ref}`;
    return { status: "landed", erased };
  }) as Promise<ControlsLanded>;
}

export interface Reclaimed {
  /** Places in a grant: of one closed or begun anew, or of what lapsed a day ago. */
  members: number;
  records: number;
  events: number;
  grants: number;
}

/** How long a peer's events are kept here: the window they are served in, and a week to notice. */
const EVENTS_KEPT_DAYS = 37;

/**
 * How long a record stays after its own deadline. Its publisher says nothing
 * of it then, not even that it deleted it. One it renews after all is asked
 * for again.
 */
const LAPSED_KEPT_SEC = 86_400;

/** When a member's own deadline passes, by the later of its record and its last renewal. */
const DEADLINE_OF = {
  peer_record: "CASE WHEN m.renewed_version > t.version THEN m.expires_at ELSE t.expires_at END",
  peer_reading:
    "LEAST(t.valid_until, CASE WHEN m.renewed_version > t.version THEN m.expires_at ELSE t.expires_at END)",
} as const;

/**
 * Deletes, at most `batch` rows of a kind at a time, what no reader sees any
 * more: what closed grants held and what earlier baselines did, records that
 * lapsed a day ago, the events of a grant nothing may be kept of or of a
 * history its publisher replaced, and events past their keep. A record goes
 * with the last place it is held at, never later. It runs beside landings and
 * never waits long for one. `origin` keeps it to one peer.
 */
export async function reclaimReceived(
  sql: postgres.Sql,
  opts: { now: string; batch?: number; origin?: string },
): Promise<Reclaimed> {
  const batch = opts.batch ?? 1000;
  const total: Reclaimed = { members: 0, records: 0, events: 0, grants: 0 };
  const inBatches = async (key: keyof Reclaimed, statement: (tx: Tx) => Promise<number>) => {
    let count: number;
    do {
      count = (await sql.begin(statement)) as number;
      total[key] += count;
    } while (count === batch);
  };
  const lapsedBefore = new Date(Date.parse(opts.now) - LAPSED_KEPT_SEC * 1000).toISOString();
  const sources = await sql<{ origin: string; source_id: string }[]>`
    SELECT DISTINCT origin, source_id FROM conditions.peer_grant
     WHERE ${opts.origin ?? null}::text IS NULL OR origin = ${opts.origin ?? null}`;
  for (const { origin, source_id: sourceId } of sources) {
    const leave = (members: string, params: unknown[]) =>
      inBatches("members", async (tx) => {
        await lockReceived(tx, origin, sourceId);
        const rows = await tx.unsafe<{ class: RecordClass; item: string }[]>(
          `DELETE FROM conditions.peer_member WHERE ctid = ANY(ARRAY(${members} LIMIT ${batch}))
           RETURNING class, item::text AS item`,
          [origin, sourceId, ...params] as never[],
        );
        const left = new Map<RecordClass, number[]>();
        for (const row of rows) {
          left.set(row.class, [...(left.get(row.class) ?? []), Number(row.item)]);
        }
        total.records += await dropOrphans(tx, left);
        return rows.length;
      });
    await leave(
      `SELECT m.ctid FROM conditions.peer_grant g
         JOIN conditions.peer_member m ON m.grant_ref = g.ref
        WHERE g.origin = $1 AND g.source_id = $2
          AND (g.state = 'closed' OR (g.baseline <> m.baseline AND g.reason IS DISTINCT FROM 'rebuilding'))`,
      [],
    );
    await leave(
      `SELECT m.ctid FROM conditions.peer_record t
         JOIN conditions.peer_member m ON m.class = t.class AND m.item = t.ref
        WHERE t.origin = $1 AND t.source_id = $2
          AND ${DEADLINE_OF.peer_record} < $3::timestamptz`,
      [lapsedBefore],
    );
    await leave(
      `SELECT m.ctid FROM conditions.peer_series s
         JOIN conditions.peer_reading t ON t.series = s.ref
         JOIN conditions.peer_member m ON m.class = 'observation' AND m.item = s.ref
        WHERE s.origin = $1 AND s.source_id = $2
          AND ${DEADLINE_OF.peer_reading} < $3::timestamptz`,
      [lapsedBefore],
    );
  }
  const eventsBefore = new Date(Date.parse(opts.now) - EVENTS_KEPT_DAYS * 86_400_000).toISOString();
  await inBatches(
    "events",
    async (tx) =>
      (
        await tx`
          DELETE FROM conditions.peer_event WHERE ctid = ANY(ARRAY(
            SELECT e.ctid FROM conditions.peer_event e
              JOIN conditions.peer_grant g ON g.ref = e.grant_ref
             WHERE (${opts.origin ?? null}::text IS NULL OR g.origin = ${opts.origin ?? null})
               AND (e.journalled_at < ${eventsBefore} OR e.epoch <> g.epoch
                 OR (g.state = 'closed' AND g.reason = ANY(${[...PURGED_REASONS]}::text[])))
             LIMIT ${batch}))`
      ).count,
  );
  // Remembered as long as anything of it is held and its publisher still tells of erasures under it.
  const closedBefore = new Date(Date.parse(opts.now) - ENDED_GRANT_TOLD_SEC * 1000).toISOString();
  await inBatches(
    "grants",
    async (tx) =>
      (
        await tx`
          DELETE FROM conditions.peer_grant WHERE ref = ANY(ARRAY(
            SELECT ref FROM conditions.peer_grant g
             WHERE g.state = 'closed'
               AND NOT EXISTS (SELECT 1 FROM conditions.peer_member m WHERE m.grant_ref = g.ref)
               AND (g.closed_at < ${closedBefore}
                 OR NOT EXISTS (SELECT 1 FROM conditions.peer_event e WHERE e.grant_ref = g.ref))
             LIMIT ${batch}))`
      ).count,
  );
  return total;
}
