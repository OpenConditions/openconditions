import type { RecordClass } from "@openconditions/model";
import type postgres from "postgres";
import { type InboundEntry, readInboundEntry } from "../admit.js";
import { eraseReceived } from "./controls.js";
import { type HeldGrant, heldGrants, stillHeld } from "./grants.js";
import { admitItem, storeItems } from "./items.js";
import {
  dropOrphans,
  erasedAmong,
  itemSource,
  joinMembers,
  lockReceived,
  type PageContext,
} from "./landing.js";

/**
 * Landing what a peer pushes: records it would be asked for in a moment. A
 * push has no say of its own. It lands under the grants held of the peer,
 * says nothing about what it leaves out, extends no deadline and moves no
 * walk, and the next walk states again or undoes what it brought.
 *
 * Everything here goes with the push itself (see push.ts).
 */

type Tx = postgres.TransactionSql;

/** A page that is no outbox page at all. */
export class PushedPageError extends Error {
  override name = "PushedPageError";
}

export interface PushLanded {
  /** Records shown now, or ended, because of the page. */
  landed: number;
  /** Entries no newer than what is held, or that no grant held covers. */
  unused: number;
  skipped: { recordId?: string; reason: string }[];
}

/** Lands one pushed page of `origin`, each entry for itself. */
export async function landPushedPage(
  ctx: PageContext,
  origin: string,
  page: unknown,
): Promise<PushLanded> {
  const items = (page as { orderedItems?: unknown } | null)?.orderedItems;
  if (!Array.isArray(items)) throw new PushedPageError("the page has no orderedItems");
  const result: PushLanded = { landed: 0, unused: 0, skipped: [] };
  const grants = await heldGrants(ctx.sql, origin, { closed: true });
  for (const item of items) {
    const read = readInboundEntry(item);
    if (!read.ok) {
      result.skipped.push({
        ...(read.recordId === undefined ? {} : { recordId: read.recordId }),
        reason: read.reason,
      });
      continue;
    }
    const { entry } = read;
    const ofSource = grants.filter((g) => g.source_id === entry.sourceId);
    let landed = false;
    if (entry.operation === "delete" && entry.reason === "rights_revoked") {
      if (ofSource.length > 0) landed = await erase(ctx, origin, entry);
    } else {
      for (const grant of ofSource) {
        if (grant.state !== "current" || grant.epoch !== entry.sourceEpoch) continue;
        const outcome = await landEntry(ctx, grant, entry);
        if (outcome === "landed") landed = true;
        else if (outcome !== "unused") {
          result.skipped.push({ recordId: entry.recordId, reason: outcome.refused });
        }
      }
    }
    if (landed) result.landed += 1;
    else result.unused += 1;
  }
  return result;
}

async function erase(ctx: PageContext, origin: string, entry: InboundEntry): Promise<boolean> {
  return ctx.sql.begin(async (tx) => {
    await lockReceived(tx, origin, entry.sourceId);
    return (await eraseReceived(tx, origin, entry.recordClass, entry.recordId, ctx.now())) > 0;
  }) as Promise<boolean>;
}

/** The record a grant holds under an id, with the version it is held at. */
async function heldItem(tx: Tx, grant: HeldGrant, cls: RecordClass, id: string) {
  const [row] = await tx<{ ref: string; version: string }[]>`
    SELECT r.ref::text AS ref, r.version::text AS version
      FROM conditions.peer_record r
      JOIN conditions.peer_member m ON m.class = r.class AND m.item = r.ref
     WHERE m.grant_ref = ${grant.ref} AND m.baseline = ${grant.baseline} AND r.origin = ${grant.origin}
       AND r.source_id = ${grant.source_id} AND r.class = ${cls} AND r.record_id = ${id}`;
  return row === undefined ? undefined : { ref: Number(row.ref), version: Number(row.version) };
}

async function landEntry(
  ctx: PageContext,
  grant: HeldGrant,
  entry: InboundEntry,
): Promise<"landed" | "unused" | { refused: string }> {
  const cls = entry.recordClass;
  if (grant.selection.coverage[cls] === undefined) return "unused";
  const now = ctx.now();
  const from = itemSource(grant, ctx, now);
  const admitted =
    entry.operation === "delete"
      ? undefined
      : admitItem(ctx, from, cls, { at: null, version: entry.version, record: entry.record });
  // A change that takes a record out of the grant ends it there, as a delete does.
  const leaves = admitted === undefined || (!admitted.ok && admitted.uncovered === true);
  if (admitted !== undefined && !admitted.ok && !leaves) return { refused: admitted.reason };
  return ctx.sql.begin(async (tx) => {
    const held = await stillHeld(tx, grant);
    // What the last walk covered, it stated. A walk under way may have passed the record already:
    // ending it here would let a page read before the end bring it back.
    if (held?.state !== "current" || entry.version <= (held.base_version ?? 0)) return "unused";
    if (leaves && held.walk !== null) return "unused";
    await lockReceived(tx, held.origin, held.source_id);
    const item = await heldItem(tx, held, cls, entry.recordId);
    if (item !== undefined && item.version >= entry.version) return "unused";
    if (leaves || admitted?.ok !== true) {
      if (item === undefined) return "unused";
      await tx`
        DELETE FROM conditions.peer_member
         WHERE grant_ref = ${held.ref} AND class = ${cls} AND item = ${item.ref}`;
      await dropOrphans(tx, new Map([[cls, [item.ref]]]));
      return "landed";
    }
    if ((await erasedAmong(tx, held.origin, [entry.recordId], now)).size > 0) return "unused";
    const stored = await storeItems(tx, cls, from, [admitted.item]);
    await joinMembers(tx, held, cls, [admitted.item], stored.refs);
    await tx`UPDATE conditions.peer_grant SET ahead = true WHERE ref = ${held.ref} AND NOT ahead`;
    return "landed";
  }) as Promise<"landed" | "unused">;
}
