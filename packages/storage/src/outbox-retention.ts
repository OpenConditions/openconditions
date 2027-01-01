/**
 * The events are written whichever services run, so the ingest service prunes them. Pull subscribers keep their cursors locally and the publisher tracks only push cursors, so it prunes the journal by age. Tier 0 can read 24 hours, Tier 1 can read 30 days and Tier 2 can have a longer governance window. The static GeoParquet archive serves older history.
 *
 * Keep at least 37 days, even if the caller requests less. The extra seven days protect readers mid-page and keep the rows that `lastPreFloorEntry` in `services/federation/src/outbox-window.ts` needs to detect a stale cursor. Pruning at the 30-day boundary would hide that gap from a Tier 1 peer and suppress the `beyondWindow` archive redirect.
 *
 * The time floor is `now - max(retentionSec, DEFAULT_OUTBOX_RETENTION_SEC, governanceWindowSec ?? 0)`. Without an archive high-water mark, pruning deletes every row whose `created_at` is strictly before that floor. What peers are told of erasures under their grants is kept longer and by itself: as long as a grant that stood when a record was erased may still be answered.
 */
import { ERASURE_TOLD_SEC } from "@openconditions/core/server";
import type postgres from "postgres";

/**
 * The Tier-1 (peered) live-serve window in seconds — 30 days. The retention
 * floor can never dip below this: an entry a Tier-1/2 peer could still pull live
 * must never be pruned. Mirrors the federation service's
 * `OUTBOX_WINDOW_TIER_1_SEC`, the widest non-governance serve window; kept
 * here because this package is the lower layer and cannot depend on the service.
 */
export const OUTBOX_RETENTION_TIER1_FLOOR_SEC = 2_592_000;

/**
 * Safety margin added on top of the widest serve window for the DEFAULT
 * retention (7 days), so a reader at the very edge of the window is
 * never cut off between the serve boundary and the prune cutoff.
 */
export const OUTBOX_RETENTION_SAFETY_MARGIN_SEC = 604_800;

/**
 * Default retention when no `retentionSec` is given: the widest serve window
 * (Tier-1, 30 days) plus the safety margin (7 days) = 37 days.
 */
export const DEFAULT_OUTBOX_RETENTION_SEC =
  OUTBOX_RETENTION_TIER1_FLOOR_SEC + OUTBOX_RETENTION_SAFETY_MARGIN_SEC;

/**
 * Rows per statement. A pool commits each batch separately and releases locks between deletes.
 */
export const DEFAULT_OUTBOX_PRUNE_BATCH_SIZE = 10_000;

export interface PruneOutboxOptions {
  /**
   * Requested retention in seconds. Clamped UP to the Tier-1 floor PLUS the
   * safety margin ({@link DEFAULT_OUTBOX_RETENTION_SEC}, applied unconditionally)
   * and to any governance window; defaults to the same value. A non-finite value
   * falls back to the default.
   */
  retentionSec?: number;
  /** The evaluation instant (ISO 8601). */
  now: string;
  /**
   * A Tier-2 governance retention window in seconds. When it exceeds the Tier-1
   * floor and the requested retention, it widens the floor (a governance anchor
   * keeps at least as much history as it serves). A non-finite value is ignored.
   */
  governanceWindowSec?: number;
  /**
   * The newest `created_at` (ISO 8601) durably captured by the archive. If supplied, prune only before the earlier of this instant and the time floor. An invalid instant aborts the prune.
   */
  archiveHighWaterIso?: string;
  /**
   * Max rows per statement. Positive fractions round down to at least one row. A non-finite or non-positive value falls back to {@link DEFAULT_OUTBOX_PRUNE_BATCH_SIZE}. Pass a pool for per-batch commits.
   */
  batchSize?: number;
}

export interface PruneOutboxResult {
  /** Number of journal rows deleted. */
  deleted: number;
  /** The computed retention floor (`now - floorSec`) as an ISO 8601 instant. */
  floorIso: string;
}

/** The requested retention clamped up to the Tier-1 floor PLUS the safety margin
 *  (applied unconditionally, so the archive redirect's pre-floor rows always
 *  survive) and any governance window; a non-finite requested value falls back
 *  to the default. */
function resolveFloorSec(retentionSec: number | undefined, governanceWindowSec: number): number {
  const requested =
    retentionSec !== undefined && Number.isFinite(retentionSec)
      ? retentionSec
      : DEFAULT_OUTBOX_RETENTION_SEC;
  const governance = Number.isFinite(governanceWindowSec) ? governanceWindowSec : 0;
  return Math.max(requested, DEFAULT_OUTBOX_RETENTION_SEC, governance);
}

/**
 * Prunes journal rows older than the tier-time floor, honouring the
 * archive-coverage guard. Idempotent — a second run at the same `now` deletes
 * nothing. Returns the number deleted and the computed floor (the retention
 * boundary, not the archive-adjusted effective cutoff).
 *
 * A source's per-class floors rise with the events that go, in the same
 * transaction, so what is provable stays known after every event has aged
 * out. One source's row and entries at a time, the row first, as its writers
 * take them: the two never wait on each other in a cycle.
 */
export async function pruneOutbox(
  sql: postgres.Sql,
  opts: PruneOutboxOptions,
): Promise<PruneOutboxResult> {
  const floorSec = resolveFloorSec(opts.retentionSec, opts.governanceWindowSec ?? 0);
  const nowMs = Date.parse(opts.now);
  const floorMs = nowMs - floorSec * 1000;
  const floorIso = new Date(floorMs).toISOString();

  // Fail CLOSED on a provided-but-unparseable high-water: an empty string (the
  // classic Compose `${VAR:-}` interpolation) or garbage must NOT silently skip
  // the guard and delete un-archived rows the operator asked to protect — throw.
  let cutoffIso = floorIso;
  if (opts.archiveHighWaterIso !== undefined) {
    const archiveMs = Date.parse(opts.archiveHighWaterIso);
    if (!Number.isFinite(archiveMs)) {
      throw new TypeError(
        `pruneOutbox: archiveHighWaterIso must be a valid ISO 8601 instant, got ` +
          `"${opts.archiveHighWaterIso}"`,
      );
    }
    if (archiveMs < floorMs) {
      // Normalize to a Z-suffixed UTC instant before it reaches Postgres, so the
      // ::timestamptz coercion reads it in UTC (a TZ-naive ISO would be
      // server-local to Postgres but UTC to Date.parse) — consistent with the
      // now-floor path, which already goes through toISOString().
      cutoffIso = new Date(archiveMs).toISOString();
    }
  }

  const batchSize =
    opts.batchSize !== undefined && Number.isFinite(opts.batchSize) && opts.batchSize > 0
      ? Math.max(1, Math.floor(opts.batchSize))
      : DEFAULT_OUTBOX_PRUNE_BATCH_SIZE;

  // In a transaction of its own, as every write of a role is.
  await sql.begin(
    (tx) => tx`
      DELETE FROM conditions.federation_erasure
       WHERE erased_at < ${new Date(nowMs - ERASURE_TOLD_SEC * 1000)}`,
  );
  const due = (db: postgres.Sql | postgres.TransactionSql) =>
    db`created_at < ${cutoffIso}::timestamptz`;

  let deleted = 0;
  const sources = await sql<{ source_id: string }[]>`
    SELECT DISTINCT source_id FROM conditions.federation_outbox WHERE ${due(sql)} ORDER BY source_id`;
  for (const { source_id } of sources) {
    let count: number;
    do {
      count = await sql.begin(async (tx) => {
        await tx`
          SELECT 1 FROM conditions.source_publication
           WHERE source_id = ${source_id} FOR NO KEY UPDATE`;
        const [result] = await tx<{ count: number }[]>`
          WITH gone AS (
            DELETE FROM conditions.federation_outbox
             WHERE seq IN (
               SELECT seq FROM conditions.federation_outbox
                WHERE source_id = ${source_id} AND ${due(tx)}
                ORDER BY created_at, seq LIMIT ${batchSize})
            RETURNING record_class, operation, version, ordinal, txid, seq
          ), last_events AS (
            SELECT DISTINCT ON (record_class) record_class, version, ordinal FROM gone
             WHERE operation <> 'erase' ORDER BY record_class, version DESC, ordinal DESC
          ), progress AS (
            UPDATE conditions.source_publication p
               SET event_floors = p.event_floors || COALESCE((
                 SELECT jsonb_object_agg(record_class, jsonb_build_object('version', version, 'ordinal', ordinal))
                   FROM last_events e
                  WHERE (e.version, e.ordinal) >
                    (COALESCE((p.event_floors -> e.record_class ->> 'version')::bigint, 0),
                     COALESCE((p.event_floors -> e.record_class ->> 'ordinal')::integer, 0))
               ), '{}'::jsonb)
             WHERE p.source_id = ${source_id} AND EXISTS (SELECT 1 FROM last_events)
          ), journal AS (
            UPDATE conditions.federation_journal j
               SET pruned_xid = last.txid, pruned_seq = last.seq
              FROM (SELECT txid, seq FROM gone ORDER BY txid DESC, seq DESC LIMIT 1) last
             WHERE j.pruned_xid IS NULL OR (j.pruned_xid, j.pruned_seq) < (last.txid, last.seq)
          ) SELECT count(*)::int AS count FROM gone`;
        return result?.count ?? 0;
      });
      deleted += count;
    } while (count === batchSize);
  }

  return { deleted, floorIso };
}
