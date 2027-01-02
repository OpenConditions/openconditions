import { ENDED_GRANT_TOLD_SEC, recordErasure } from "@openconditions/core/server";
import type { RecordClass } from "@openconditions/model";
import { lockInstanceRevision, suppressReceived } from "@openconditions/storage";
import type postgres from "postgres";
import { type ControlsPage, type ControlsRequest, isErasure } from "../contract/messages.js";
import { PROTOCOL_VERSION } from "../contract/selection.js";
import { PURGED_REASONS } from "./authority.js";
import { disposeBatch } from "./disposal.js";
import { rememberPlaces } from "./erasures.js";
import {
  type HeldGrant,
  hideUntilRead,
  lockGrant,
  lockSourceGrants,
  type ReceiverContext,
} from "./grants.js";
import { dropOrphans, later, lockErasures, lockReceived } from "./landing.js";
import { shownUntil } from "./schedule.js";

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
interface ErasedPlace {
  class: RecordClass;
  position: number;
  version: number;
  /** Another record named it, which may be held here though this one is not. */
  referred: boolean;
}

/**
 * A position may not have a known id yet, and a grant may have ended.
 * Remember each position independently of grant membership. Resolve all known
 * ids before suppressing any bodies, including readings identified by series.
 * A revisioned position should identify one immutable id. Seek directly
 * to each distinct id even if two were recorded at the same position.
 * Takes the instance revision, source grants and erasure lock, in that order,
 * in the caller's transaction.
 */
async function eraseAt(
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
    SELECT p.class,p.position,e.record_id FROM p CROSS JOIN unnest(${refs}::bigint[]) g(ref)
      CROSS JOIN LATERAL (
        WITH RECURSIVE known AS (
          (SELECT record_id FROM conditions.peer_event
            WHERE grant_ref=g.ref AND epoch=${grant.epoch} AND class=p.class AND position=p.position
            ORDER BY record_id LIMIT 1)
          UNION ALL
          SELECT next_id.record_id FROM known k CROSS JOIN LATERAL (
            SELECT record_id FROM conditions.peer_event
             WHERE grant_ref=g.ref AND epoch=${grant.epoch} AND class=p.class AND position=p.position
               AND record_id > k.record_id ORDER BY record_id LIMIT 1
          ) next_id
        ) SELECT record_id FROM known
      ) e`;
  const ids = [...new Set(held.map((row) => row.id))];
  for (const id of ids) await recordErasure(tx, id, now, grant.origin);
  const unknown = fresh.some(
    (p) =>
      p.referred &&
      p.class !== "observation" &&
      !held.some((h) => h.class === p.class && Number(h.position) === p.position),
  );
  if (unknown) {
    // The event key lets us fence possible references without inspecting all
    // retained bodies. Independent events, including cancellations, survive.
    await hideUntilRead(tx, refs, "erasure");
    await tx`UPDATE conditions.peer_grant g
      SET dependency_revision = dependency_revision + 1, event_version = NULL, event_ordinal = NULL
      WHERE g.ref = ANY(${refs}::bigint[]) AND EXISTS (
        SELECT FROM conditions.peer_event e WHERE e.grant_ref = g.ref
          AND e.history_revision = g.history_revision AND e.dependency_revision = g.dependency_revision)`;
  }
  // An erasure of what this instance neither holds nor may have a reference to changes nothing here.
  if (unknown || ids.length > 0) await suppressReceived(tx, [grant.origin], ids);
  return ids.length;
}

export type ControlsLanded =
  | {
      status: "landed";
      erased: number;
      /** The kinds of the controls passed over, one for each: this release does not know them. */
      unknown: string[];
    }
  | { status: "stale" }
  | { status: "malformed"; reason: string };

/** Applies one page of a grant's erasures and notes how far they were read, in one commit. */
export async function landControlsPage(
  ctx: ReceiverContext,
  grant: HeldGrant,
  request: ControlsRequest,
  page: ControlsPage,
  { deferDisposal = false }: { deferDisposal?: boolean } = {},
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
  const result = await ctx.sql.begin(async (tx): Promise<ControlsLanded> => {
    if (page.controls.length) await lockInstanceRevision(tx);
    await lockSourceGrants(tx, grant);
    const held = await lockGrant(tx, grant.ref);
    if (
      held?.grant_id !== grant.grant_id ||
      held.epoch !== grant.epoch ||
      held.control_revision !== grant.control_revision ||
      held.control_version !== grant.control_version ||
      held.control_ordinal !== grant.control_ordinal
    ) {
      return { status: "stale" };
    }
    await lockErasures(tx);
    const erased = await eraseAt(
      tx,
      held,
      page.controls.filter(isErasure).map(({ class: cls, position, at, referred }) => ({
        class: cls,
        position,
        version: at.version,
        referred,
      })),
      now,
    );
    await tx`
      UPDATE conditions.peer_grant
         SET control_version = ${page.through.version}, control_ordinal = ${page.through.ordinal},
             controls_pending = ${page.more}, control_revision = control_revision + 1,
             shown_until = CASE WHEN ${page.more} THEN shown_until ELSE ${shownUntil(now)}::timestamptz END
       WHERE ref = ${held.ref}`;
    const unknown = page.controls.flatMap((c) => (isErasure(c) ? [] : [c.kind]));
    return { status: "landed", erased, unknown };
  });
  // Release the instance, grants and erasure lock before physical disposal.
  if (!deferDisposal && result.status === "landed" && result.erased)
    await disposeBatch(ctx.sql, grant.origin);
  return result;
}

export interface Reclaimed {
  /** Places in a grant: of one closed or begun anew, or of what lapsed a day ago. */
  members: number;
  records: number;
  events: number;
  gaps: number;
  marks: number;
  grants: number;
}

/** How long a peer's events are kept here: the window they are served in, and a week to notice. */
const EVENTS_KEPT_DAYS = 37;

/** Cap the number of short transactions per kind even on a fast database. */
const MAX_BATCHES = 32;

/**
 * How long a record stays after its own deadline. Its publisher says nothing
 * of it then, not even that it deleted it. One it renews after all is asked
 * for again.
 */
const LAPSED_KEPT_SEC = 86_400;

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
  opts: {
    now: string;
    batch?: number;
    origin?: string;
    /** Background upkeep may start further batches of each kind within this time. */
    historyBudgetMs?: number;
  },
): Promise<Reclaimed> {
  const batch = opts.batch ?? 1000;
  const total: Reclaimed = { members: 0, records: 0, events: 0, gaps: 0, marks: 0, grants: 0 };
  const lapsedBefore = new Date(Date.parse(opts.now) - LAPSED_KEPT_SEC * 1000).toISOString();
  // Find only sources with reclaimable rows. Recheck under the source lock:
  // a walk or renewal may have made this membership current in the meantime.
  const candidates = (
    db: postgres.Sql | Tx,
    origin: string | null,
    source: string | null,
    limit: number,
  ) => db`
    SELECT g.origin, g.source_id, m.ctid AS place
      FROM conditions.peer_member m
      JOIN conditions.peer_grant g ON g.ref = m.grant_ref
      LEFT JOIN conditions.peer_record r ON r.class = m.class AND r.ref = m.item
      LEFT JOIN conditions.peer_reading d ON m.class = 'observation' AND d.series = m.item
     WHERE (${origin}::text IS NULL OR g.origin = ${origin})
       AND (${source}::text IS NULL OR g.source_id = ${source})
       AND NOT EXISTS (SELECT FROM conditions.peer_erasure w WHERE w.origin = g.origin)
       AND (g.state = 'closed' OR (g.baseline <> m.baseline AND g.reason IS DISTINCT FROM 'rebuilding')
         OR CASE WHEN m.shared_version IS NOT NULL THEN m.expires_at
                 ELSE LEAST(d.valid_until, r.expires_at, d.expires_at) END < ${lapsedBefore}::timestamptz)
     LIMIT ${limit}`;
  const removeMembers = async () => {
    let members = 0;
    const sources = await sql<{ origin: string; source_id: string }[]>`
    SELECT DISTINCT origin, source_id FROM (${candidates(sql, opts.origin ?? null, null, batch)}) c`;
    for (const { origin, source_id: sourceId } of sources) {
      if (members >= batch) break;
      await sql.begin(async (tx) => {
        await lockReceived(tx, origin, sourceId, false, true);
        const rows = await tx<{ class: RecordClass; item: string }[]>`
        DELETE FROM conditions.peer_member WHERE ctid IN (
          SELECT place FROM (${candidates(tx, origin, sourceId, batch - members)}) c)
        RETURNING class, item::text AS item`;
        const left = new Map<RecordClass, number[]>();
        for (const row of rows) {
          const items = left.get(row.class) ?? [];
          items.push(Number(row.item));
          left.set(row.class, items);
        }
        total.records += await dropOrphans(tx, left);
        members += rows.length;
      });
    }
    return { count: members };
  };
  const eventsBefore = new Date(Date.parse(opts.now) - EVENTS_KEPT_DAYS * 86_400_000).toISOString();
  const closedBefore = new Date(Date.parse(opts.now) - ENDED_GRANT_TOLD_SEC * 1000).toISOString();
  const tasks = {
    members: removeMembers,
    events: () => sql`
    DELETE FROM conditions.peer_event WHERE ctid = ANY(ARRAY(
      SELECT e.ctid FROM conditions.peer_event e
        JOIN conditions.peer_grant g ON g.ref = e.grant_ref
       WHERE (${opts.origin ?? null}::text IS NULL OR g.origin = ${opts.origin ?? null})
         AND (e.journalled_at < ${eventsBefore} OR e.epoch <> g.epoch
           OR e.history_revision <> g.history_revision OR e.dependency_revision NOT IN (0, g.dependency_revision)
           OR (g.state = 'closed' AND (g.reason = ANY(${[...PURGED_REASONS]}::text[])
             OR g.closed_at < ${closedBefore})))
       LIMIT ${batch} FOR UPDATE OF e SKIP LOCKED))`,
    marks: () => sql`
    DELETE FROM conditions.peer_mark WHERE ctid = ANY(ARRAY(
      SELECT m.ctid FROM conditions.peer_mark m JOIN conditions.peer_grant g ON g.ref = m.grant_ref
       WHERE (${opts.origin ?? null}::text IS NULL OR g.origin = ${opts.origin ?? null})
         AND (g.state = 'closed' OR m.mark_revision <> g.mark_revision)
       LIMIT ${batch} FOR UPDATE OF m SKIP LOCKED))`,
    // A projection may have only gaps. Keep them with their cursor across
    // an ordinary release, and drain them at the same pace as events.
    gaps: () => sql`
    DELETE FROM conditions.peer_event_gap WHERE ctid = ANY(ARRAY(
      SELECT e.ctid FROM conditions.peer_event_gap e JOIN conditions.peer_grant g ON g.ref = e.grant_ref
       WHERE (${opts.origin ?? null}::text IS NULL OR g.origin = ${opts.origin ?? null})
         AND (e.noted_at < ${eventsBefore} OR e.epoch <> g.epoch OR e.history_revision <> g.history_revision
           OR (g.state = 'closed' AND (g.reason = ANY(${[...PURGED_REASONS]}::text[])
             OR g.closed_at < ${closedBefore})))
       LIMIT ${batch} FOR UPDATE OF e SKIP LOCKED))`,
  };
  // Give every kind one turn, then alternate full batches while time remains.
  // Never budget a larger transaction or revisit a kind that ran out of work.
  const until = performance.now() + (opts.historyBudgetMs ?? 0);
  const pending = new Set(Object.keys(tasks) as (keyof typeof tasks)[]);
  let disposing = true;
  for (let turn = 0; (disposing || pending.size) && turn < MAX_BATCHES; turn++) {
    if (disposing) {
      const removed = await disposeBatch(sql, opts.origin, { batch });
      if (removed) {
        total.members += removed.members;
        total.records += removed.records;
        total.events += removed.events;
      } else disposing = false;
    }
    for (const kind of pending) {
      if (turn > 0 && performance.now() >= until) break;
      const { count } = await tasks[kind]();
      total[kind] += count;
      if (count < batch) pending.delete(kind);
    }
    if (performance.now() >= until) break;
  }
  // Keep the erasure cursor until the last control page, even if an earlier
  // page erased every body. Never cascade an unbounded set of children.
  const grants = await sql`
    DELETE FROM conditions.peer_grant WHERE ref = ANY(ARRAY(
      SELECT ref FROM conditions.peer_grant g
       WHERE g.state = 'closed' AND (${opts.origin ?? null}::text IS NULL OR g.origin = ${opts.origin ?? null})
         AND (g.controls_pending IS NOT TRUE OR g.closed_at < ${closedBefore})
         AND NOT EXISTS (SELECT 1 FROM conditions.peer_member m WHERE m.grant_ref = g.ref)
         AND NOT EXISTS (SELECT 1 FROM conditions.peer_mark m WHERE m.grant_ref = g.ref)
         AND NOT EXISTS (SELECT 1 FROM conditions.peer_event e WHERE e.grant_ref = g.ref)
         AND NOT EXISTS (SELECT 1 FROM conditions.peer_event_gap e WHERE e.grant_ref = g.ref)
       LIMIT ${batch} FOR UPDATE OF g SKIP LOCKED))`;
  total.grants = grants.count;
  return total;
}
