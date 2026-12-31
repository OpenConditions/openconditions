/**
 * The operator's erasure (a GDPR request, a takedown) of one of this
 * instance's own records: the record is tombstoned `rights_revoked`, which
 * takes its content, its history and its earlier events with it and leaves an
 * event of its end for whoever was given it, and the erasure is noted
 * (`conditions.federation_tombstone`), so the record does not come back from
 * a peer either.
 */

import { type RevisionedClass, recordErasure } from "@openconditions/core/server";
import { parseRecordId, type Registry } from "@openconditions/model";
import {
  openSourcePublication,
  type SourcePublication,
  tombstoneRecords,
  updateCanonicalView,
} from "@openconditions/storage";
import type postgres from "postgres";

/**
 * A feature erased outside a source's poll leaves the canonical feature it
 * was linked into, as a withdrawn one does: its cluster is recomputed without it and the fused
 * rows it fed follow, so its readings and location stop showing there.
 */
async function leaveCanonicalView(
  publication: SourcePublication,
  registry: Registry,
  ref: { class: string; id: string },
  sourceId: string,
  ctx: { instanceId: string; now: string },
): Promise<void> {
  if (ref.class !== "feature") return;
  await updateCanonicalView(
    publication,
    registry,
    { sourceId, featureIds: [ref.id], observations: [] },
    ctx,
  );
}

/**
 * Erases a record held here: tombstones it `rights_revoked` in its source's
 * publication (a new revision, and its revision history removed) and records
 * the erasure fact. Erasing an erased record
 * changes nothing.
 */
export async function eraseRecord(
  sql: postgres.Sql,
  registry: Registry,
  ref: { class: RevisionedClass; id: string },
  now: string,
  instanceId: string,
): Promise<"erased" | "already erased" | "not found"> {
  if (parseRecordId(ref.id)?.class !== ref.class)
    throw new TypeError("record id and class disagree");
  return sql.begin(async (tx) => {
    const load = () =>
      tx.unsafe<{ source_id: string; tombstone_reason: string | null }[]>(
        `SELECT source_id, tombstone_reason FROM conditions.${ref.class} WHERE id = $1`,
        [ref.id],
      );
    const [found] = await load();
    if (found === undefined) return "not found";
    const { source_id: sourceId } = found;
    const publication = await openSourcePublication(tx, [sourceId]);
    // Its source may have purged or ended it while the lock was waited for.
    const [row] = await load();
    if (row === undefined) return "not found";
    if (row.tombstone_reason === ERASURE_REASON) return "already erased";
    await tombstoneRecords(publication, sourceId, ref.class, [ref.id], ERASURE_REASON, {
      registry,
      now,
    });
    await leaveCanonicalView(publication, registry, ref, sourceId, { instanceId, now });
    await recordErasure(tx, ref.id, now);
    return "erased";
  }) as Promise<"erased" | "already erased" | "not found">;
}

/** The tombstone reason that erases: the rights to the record were revoked. */
const ERASURE_REASON = "rights_revoked";
