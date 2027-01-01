import type { RecordClass } from "@openconditions/model";
import { lockInstanceRevision } from "@openconditions/storage";
import type postgres from "postgres";
import { z } from "zod";
import { type InboundEntry, readInboundEntry } from "../admit.js";
import { History } from "../contract/messages.js";
import { decodeOutboxCursor } from "../outbox.js";
import { eraseAt } from "./controls.js";
import { DisposalPending, disposeBatch } from "./disposal.js";
import { erasedAmong, landWithErasures, redacted } from "./erasures.js";
import { type HeldGrant, heldGrants, lockSourceGrants, stillHeld, voidBaseline } from "./grants.js";
import { admitItem, ConflictingBody, storeItems } from "./items.js";
import {
  dropOrphans,
  itemSource,
  joinMembers,
  lockErasures,
  lockReceived,
  markEnded,
  notEnded,
  type PageContext,
} from "./landing.js";

/**
 * Landing what a peer pushes: records it would be asked for in a moment. A
 * push has no say of its own. It lands under the grants held of the peer,
 * says nothing about what it leaves out, extends no deadline and moves no
 * walk, and the next walk states again or undoes what it brought.
 *
 * Pushes come late, twice and out of order, beside the walks. So every entry
 * is held against what is known of its place: what a walk covers, what is held
 * there at which version, and when it was last known to hold nothing.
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

const JOURNAL_CLASSES = ["feature", "offer", "situation"] as const;
const Reset = z.object({
  epoch: History.shape.epoch,
  highWaterMark: z.string().transform(decodeOutboxCursor),
  priorityRestricted: z.boolean().optional(),
  gap: z.object({
    reset: z.literal(true),
    reason: z.enum(["restricted", "oversize", "unproven"]),
    scope: z.string().regex(/^[0-9a-f]{64}$/),
    classes: z.array(z.enum(JOURNAL_CLASSES)).min(1).optional(),
  }),
});

function readReset(page: unknown) {
  if ((page as { gap?: unknown }).gap === undefined) return;
  const parsed = Reset.safeParse(page);
  if (!parsed.success || !parsed.data.highWaterMark || parsed.data.highWaterMark.txid === "0") {
    throw new PushedPageError("invalid push gap");
  }
  const { epoch, highWaterMark, priorityRestricted, gap } = parsed.data;
  const classes = [...new Set(gap.classes ?? JOURNAL_CLASSES)].sort();
  const scope = [gap.scope, priorityRestricted ? "priority" : "all", ...classes].join(":");
  return { epoch, scope, classes, ...highWaterMark };
}

/** Lands one pushed page of `origin`, each entry for itself. */
export async function landPushedPage(
  ctx: PageContext,
  origin: string,
  page: unknown,
): Promise<PushLanded> {
  const items = (page as { orderedItems?: unknown } | null)?.orderedItems;
  if (!Array.isArray(items)) throw new PushedPageError("the page has no orderedItems");
  const reset = readReset(page);
  const result: PushLanded = { landed: 0, unused: 0, skipped: [] };
  const grants = await heldGrants(ctx.sql, origin, { closed: true });
  let waiting: DisposalPending | undefined;
  let erased = false;
  for (const item of items) {
    const read = readInboundEntry(origin, item);
    if (!read.ok) {
      result.skipped.push({
        ...(read.recordId === undefined ? {} : { recordId: read.recordId }),
        reason: read.reason,
      });
      continue;
    }
    const { entry } = read;
    const ofSource = grants.filter(
      (g) => g.source_id === entry.sourceId && g.epoch === entry.sourceEpoch,
    );
    let landed = false;
    if (entry.operation === "erase") {
      const [grant] = ofSource;
      if (grant !== undefined) landed = await erase(ctx, grant, entry);
      erased ||= landed;
    } else {
      for (const grant of ofSource) {
        if (grant.state === "closed") continue;
        // Continue through every erasure and reset before asking the
        // sender to retry a page whose data has to wait for disposal.
        if (waiting) break;
        const outcome = await landEntry(ctx, grant, entry).catch((error: unknown) => {
          if (!(error instanceof DisposalPending)) throw error;
          waiting = error;
          return "unused" as const;
        });
        if (outcome === "landed") landed = true;
        else if (outcome !== "unused") {
          result.skipped.push({ recordId: entry.recordId, reason: outcome.refused });
        }
      }
    }
    if (landed) result.landed += 1;
    else result.unused += 1;
  }
  if (reset) {
    // Deduplicate only the reset, never an erasure in the same delivery.
    // Lock the history established by pull through the invalidation. An
    // old installation cannot change it or reset its successor's grants.
    await ctx.sql.begin(async (tx) => {
      const [fresh] = await tx`
        INSERT INTO conditions.peer_push_reset AS seen (origin, scope, epoch, txid, seq)
        SELECT peer_instance_id, ${reset.scope}, epoch, ${reset.txid}::xid8, ${reset.seq}
          FROM conditions.peer_history
         WHERE peer_instance_id = ${origin} AND epoch = ${reset.epoch} FOR SHARE
        ON CONFLICT (origin, scope) DO UPDATE
          SET epoch = excluded.epoch, txid = excluded.txid, seq = excluded.seq
          WHERE seen.epoch <> excluded.epoch OR (seen.txid, seen.seq) < (excluded.txid, excluded.seq)
        RETURNING 1`;
      if (!fresh) return;
      // A gap names no source. It covers only the subscription's journal classes.
      const grants = await tx<{ ref: number }[]>`
        SELECT ref::float8 AS ref FROM conditions.peer_grant
         WHERE origin = ${origin} AND state <> 'closed'
           AND selection->'coverage' ?| ${reset.classes}::text[]
         ORDER BY ref FOR UPDATE`;
      await voidBaseline(
        tx,
        grants.map(({ ref }) => ref),
        "push_gap",
      );
    });
  }
  // Give the page one disposal turn after all its controls have committed.
  if (erased) await disposeBatch(ctx.sql, origin);
  if (waiting) throw waiting;
  return result;
}

type Erasure = Extract<InboundEntry, { operation: "erase" }>;
type Change = Exclude<InboundEntry, Erasure>;

async function erase(ctx: PageContext, grant: HeldGrant, entry: Erasure): Promise<boolean> {
  return ctx.sql.begin(async (tx) => {
    await lockInstanceRevision(tx);
    await lockSourceGrants(tx, grant);
    await lockErasures(tx);
    const { recordClass, position, version } = entry;
    return (
      (await eraseAt(
        tx,
        grant,
        [{ class: recordClass, position, version, referred: true }],
        ctx.now(),
      )) > 0
    );
  });
}

/** The record a grant holds at a place, with the version it is held at. */
async function heldAt(tx: Tx, grant: HeldGrant, cls: RecordClass, position: number) {
  const [row] = await tx<{ ref: string; version: string }[]>`
    SELECT m.item::text AS ref, m.body_version::text AS version
      FROM conditions.peer_member m
     WHERE m.grant_ref = ${grant.ref} AND m.class = ${cls} AND m.position = ${position}
       AND m.baseline = ${grant.baseline}`;
  return row === undefined ? undefined : { ref: Number(row.ref), version: Number(row.version) };
}

async function landEntry(
  ctx: PageContext,
  grant: HeldGrant,
  entry: Change,
): Promise<"landed" | "unused" | { refused: string }> {
  const cls = entry.recordClass;
  if (grant.selection.coverage[cls] === undefined) return "unused";
  const now = ctx.now();
  const from = itemSource(grant, ctx, now);
  const { position, version } = entry;
  const admitted =
    entry.operation === "delete" || entry.operation === "exit"
      ? undefined
      : admitItem(ctx, from, cls, { at: position, version, record: entry.record });
  // A change that takes a record out of the grant ends it there, as a delete does.
  const leaves = admitted === undefined || (!admitted.ok && admitted.uncovered === true);
  if (admitted !== undefined && !admitted.ok && !leaves) return { refused: admitted.reason };
  const landing = landWithErasures(ctx.sql, async (tx, erasing) => {
    // An end tells nobody anything that an erasure still to be read could
    // forbid, and its sender never repeats it once it was acknowledged. Only
    // what would be shown waits for the erasures.
    const held = await stillHeld(tx, grant, () => ctx.now(), { checking: leaves });
    if (held === undefined) return "unused";
    // What the last walk covered it said itself, and the one under way will say
    // what holds. It may wait for erasures too, so no end is left to it.
    const covered = Math.max(held.base_version ?? 0, leaves ? 0 : (held.walk?.startVersion ?? 0));
    if (version <= covered) return "unused";
    await lockReceived(tx, held.origin, held.source_id, erasing);
    const item = await heldAt(tx, held, cls, position);
    if (leaves || admitted?.ok !== true) {
      // Noted whether or not anything is held there: what it ended may still be on its way.
      // An exit retracts the prior version from the subscription. The same
      // version can still be stated under a wider current grant.
      const through = entry.operation === "exit" ? version - 1 : version;
      await markEnded(tx, held.ref, cls, [{ at: position, version: through }]);
      if (entry.operation === "exit" && version > held.received_version) {
        // The replacement did not come with the exit. Even an empty check
        // cannot settle whether it belongs to this grant at the new version.
        await tx`UPDATE conditions.peer_grant SET received_version = ${version} WHERE ref = ${held.ref}`;
      }
      if (item === undefined || item.version > through) return "unused";
      await tx`
        DELETE FROM conditions.peer_member
         WHERE grant_ref = ${held.ref} AND class = ${cls} AND position = ${position}`;
      await dropOrphans(tx, new Map([[cls, [item.ref]]]));
      return "landed";
    }
    // Until a source has been read whole, nothing of it is shown, so there is nothing to be early for.
    if (held.state !== "current" || (item !== undefined && item.version >= version)) {
      return "unused";
    }
    if ((await notEnded(tx, held.ref, cls, [admitted.item])).length === 0) return "unused";
    const items = redacted(
      [admitted.item],
      await erasedAmong(tx, held, [admitted.item], now, erasing),
    );
    if (items.length === 0) return "unused";
    const stored = await storeItems(tx, cls, from, items);
    await joinMembers(tx, held, cls, stored);
    await tx`
      UPDATE conditions.peer_grant SET received_version = GREATEST(received_version, ${version})
       WHERE ref = ${held.ref}`;
    return "landed";
  });
  return landing.catch((error: unknown) => {
    if (error instanceof ConflictingBody) return { refused: error.message };
    throw error;
  }) as Promise<"landed" | "unused" | { refused: string }>;
}
