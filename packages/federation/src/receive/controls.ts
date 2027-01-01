import { ENDED_GRANT_TOLD_SEC, recordErasure } from "@openconditions/core/server";
import type { RecordClass } from "@openconditions/model";
import type postgres from "postgres";
import type { ControlsPage, ControlsRequest } from "../contract/messages.js";
import { PROTOCOL_VERSION } from "../contract/selection.js";
import { type HeldGrant, lockGrant, type ReceiverContext, voidBaseline } from "./grants.js";
import { lockErasures, lockReceived } from "./landing.js";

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

/** Deletes a peer's record wherever it was received, and keeps the peer's out from now on. Called under {@link lockErasures}. */
export async function eraseReceived(
  tx: Tx,
  origin: string,
  cls: RecordClass,
  id: string,
  now: string,
): Promise<number> {
  await recordErasure(tx, id, now, origin);
  return deleteReceived(tx, origin, cls, id);
}

/**
 * The operator's erasure of a record received from peers: deleted whoever
 * sent it, and kept out whoever sends it. Returns the peers it was from.
 */
export async function eraseReceivedHere(
  sql: postgres.Sql,
  cls: RecordClass,
  id: string,
  now: string,
): Promise<string[]> {
  return sql.begin(async (tx) => {
    await lockErasures(tx);
    const held = await tx<{ origin: string }[]>`
      SELECT origin FROM conditions.peer_record WHERE class = ${cls} AND record_id = ${id}
      UNION
      SELECT g.origin FROM conditions.peer_event e
        JOIN conditions.peer_grant g ON g.ref = e.grant_ref
       WHERE e.class = ${cls} AND e.record_id = ${id}
      ORDER BY 1`;
    for (const { origin } of held) await deleteReceived(tx, origin, cls, id);
    // What peers sent about it goes too; the next pages leave it out.
    await tx`DELETE FROM conditions.peer_series WHERE feature_id = ${id}`;
    await tx`DELETE FROM conditions.peer_record WHERE subject_id = ${id}`;
    if (held.length > 0) await recordErasure(tx, id, now);
    return held.map((row) => row.origin);
  }) as Promise<string[]>;
}

/** Deletes a peer's record and every event of it. Returns how many rows went. */
async function deleteReceived(
  tx: Tx,
  origin: string,
  cls: RecordClass,
  id: string,
): Promise<number> {
  const gone = await tx<{ ref: string }[]>`
    DELETE FROM conditions.peer_record
     WHERE origin = ${origin} AND class = ${cls} AND record_id = ${id}
    RETURNING ref::text AS ref`;
  await tx`
    DELETE FROM conditions.peer_member
     WHERE class = ${cls} AND item = ANY(${gone.map((row) => Number(row.ref))}::bigint[])`;
  const events = await tx`
    DELETE FROM conditions.peer_event e USING conditions.peer_grant g
     WHERE g.ref = e.grant_ref AND g.origin = ${origin} AND e.class = ${cls} AND e.record_id = ${id}`;
  return gone.length + events.count;
}

export type ControlsLanded =
  | { status: "landed"; erased: number; repaired: boolean }
  | { status: "stale" }
  | { status: "malformed"; reason: string };

/** Applies one page of a grant's controls and notes how far they were read, in one commit. */
export async function landControlsPage(
  ctx: ReceiverContext,
  grant: HeldGrant,
  request: ControlsRequest,
  page: ControlsPage,
): Promise<ControlsLanded> {
  if (
    page.grant !== request.grant ||
    page.origin !== request.origin ||
    page.audience !== request.audience
  ) {
    return { status: "malformed", reason: "the page answers for another grant" };
  }
  const now = ctx.now();
  return ctx.sql.begin(async (tx): Promise<ControlsLanded> => {
    const held = await lockGrant(tx, grant.ref);
    if (
      held?.grant_id !== grant.grant_id ||
      held.control_version !== grant.control_version ||
      held.control_ordinal !== grant.control_ordinal
    ) {
      return { status: "stale" };
    }
    await lockErasures(tx);
    let erased = 0;
    let repaired = false;
    for (const control of page.controls) {
      if (control.kind === "erase") {
        erased += await eraseReceived(tx, held.origin, control.class, control.id, now);
      } else {
        repaired = true;
      }
    }
    if (repaired) {
      await voidBaseline(tx, held.ref, "repair");
      // And what is left of ended grants of the source: one its publisher forgot is told of nothing any more.
      await tx`
        DELETE FROM conditions.peer_event e USING conditions.peer_grant g
         WHERE g.ref = e.grant_ref AND (g.ref = ${held.ref}
           OR (g.origin = ${held.origin} AND g.source_id = ${held.source_id} AND g.state = 'closed'))`;
      await tx`
        UPDATE conditions.peer_grant SET event_version = NULL, event_ordinal = NULL
         WHERE ref = ${held.ref}`;
    }
    // Positions of the history the grant was given in: another one is read from its start again.
    if (page.epoch === held.epoch) {
      await tx`
        UPDATE conditions.peer_grant
           SET control_version = ${page.through.version}, control_ordinal = ${page.through.ordinal}
         WHERE ref = ${held.ref}`;
    }
    return { status: "landed", erased, repaired };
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
 * more: members of closed grants and of earlier baselines, those whose
 * records lapsed a day ago, records in no grant, the events of a source whose rights are gone, and events past their
 * keep. It runs beside landings and never waits long for one.
 */
export async function reclaimReceived(
  sql: postgres.Sql,
  opts: { now: string; batch?: number },
): Promise<Reclaimed> {
  const batch = opts.batch ?? 1000;
  const total: Reclaimed = { members: 0, records: 0, events: 0, grants: 0 };
  const inBatches = async (
    key: keyof Reclaimed,
    statement: (tx: Tx) => Promise<{ count: number }>,
  ) => {
    let count: number;
    do {
      ({ count } = (await sql.begin(statement)) as { count: number });
      total[key] += count;
    } while (count === batch);
  };
  await inBatches(
    "members",
    (tx) => tx`
      DELETE FROM conditions.peer_member WHERE ctid = ANY(ARRAY(
        SELECT m.ctid FROM conditions.peer_member m
          LEFT JOIN conditions.peer_grant g
            ON g.ref = m.grant_ref AND g.state <> 'closed' AND g.baseline = m.baseline
         WHERE g.ref IS NULL LIMIT ${batch} FOR UPDATE OF m SKIP LOCKED))`,
  );
  const lapsedBefore = new Date(Date.parse(opts.now) - LAPSED_KEPT_SEC * 1000).toISOString();
  const sources = await sql<{ origin: string; source_id: string }[]>`
    SELECT DISTINCT origin, source_id FROM conditions.peer_grant`;
  for (const { origin, source_id: sourceId } of sources) {
    for (const [table, from] of [
      ["peer_record", "peer_record t ON t.class = m.class AND t.ref = m.item"],
      [
        "peer_reading",
        `peer_series s ON m.class = 'observation' AND s.ref = m.item
           JOIN conditions.peer_reading t ON t.series = s.ref`,
      ],
    ] as const) {
      const owner = table === "peer_record" ? "t" : "s";
      await inBatches("members", async (tx) => {
        await lockReceived(tx, origin, sourceId);
        return tx.unsafe(
          `DELETE FROM conditions.peer_member WHERE ctid = ANY(ARRAY(
             SELECT m.ctid FROM conditions.peer_member m JOIN conditions.${from}
              WHERE ${owner}.origin = $1 AND ${owner}.source_id = $2
                AND ${DEADLINE_OF[table]} < $3::timestamptz LIMIT ${batch}))`,
          [origin, sourceId, lapsedBefore],
        );
      });
    }
    for (const [table, classes] of [
      ["peer_record", "m.class = t.class"],
      ["peer_series", "m.class = 'observation'"],
    ] as const) {
      await inBatches("records", async (tx) => {
        await lockReceived(tx, origin, sourceId);
        return tx.unsafe(
          `DELETE FROM conditions.${table} WHERE ref = ANY(ARRAY(
             SELECT t.ref FROM conditions.${table} t
              WHERE t.origin = $1 AND t.source_id = $2
                AND NOT EXISTS (SELECT 1 FROM conditions.peer_member m
                                 WHERE ${classes} AND m.item = t.ref) LIMIT ${batch}))`,
          [origin, sourceId],
        );
      });
    }
  }
  const eventsBefore = new Date(Date.parse(opts.now) - EVENTS_KEPT_DAYS * 86_400_000).toISOString();
  await inBatches(
    "events",
    (tx) => tx`
      DELETE FROM conditions.peer_event WHERE ctid = ANY(ARRAY(
        SELECT e.ctid FROM conditions.peer_event e
          JOIN conditions.peer_grant g ON g.ref = e.grant_ref
         WHERE e.journalled_at < ${eventsBefore} OR (g.state = 'closed' AND g.reason = 'withdrawn')
         LIMIT ${batch}))`,
  );
  // Remembered as long as its publisher still tells of erasures under it.
  const closedBefore = new Date(Date.parse(opts.now) - ENDED_GRANT_TOLD_SEC * 1000).toISOString();
  await inBatches(
    "grants",
    (tx) => tx`
      DELETE FROM conditions.peer_grant WHERE ref = ANY(ARRAY(
        SELECT ref FROM conditions.peer_grant g
         WHERE g.closed_at < ${closedBefore}
           AND NOT EXISTS (SELECT 1 FROM conditions.peer_member m WHERE m.grant_ref = g.ref)
         LIMIT ${batch}))`,
  );
  return total;
}
