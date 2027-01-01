import { type SkipCounts, skippedRecords } from "@openconditions/ingest-framework";
import { clearShrink } from "@openconditions/storage";
import type postgres from "postgres";
import type { RoleOwner } from "../authority/lease.js";
import { type AttemptTerminal, guardRole } from "../authority/permit.js";
import { spentBy } from "../authority/spent.js";
import type { Work } from "../authority/work.js";
import { scrubFeedMessage } from "../feed-error.js";

type Sql = postgres.Sql | postgres.TransactionSql;

export const POLL_OUTCOMES = [
  "changed",
  "validated_unchanged",
  "complete_empty",
  "partial",
  "failed",
  "skipped_overlap",
  "missing_configuration",
  /** The instance has no room for it: nothing was written, and what is stored goes stale. */
  "held",
] as const;
export type SourcePollOutcome = (typeof POLL_OUTCOMES)[number];

interface PublicationFacts {
  activeEvents: number;
  /** Every record the source publishes now, its sites as well as its events. */
  rowCount: number;
  inserted: number;
  updated: number;
  deleted: number;
  rejected: number;
}

/**
 * When all the parts of a source that state its readings, its offers or
 * anything else last answered, where that is not the poll itself. Null for
 * parts of which one has not answered since this process knows of them: what
 * was known before stands.
 */
export interface PartsAnswered {
  readings?: string | null;
  offers?: string | null;
  records?: string | null;
}

export interface SourceStatusUpdate {
  /** A complete empty answer can be accepted without a record publication. */
  acceptedPolls?: readonly string[];
  freshnessWindowSec: number;
  outcome: SourcePollOutcome | "error";
  attemptAt?: string;
  networkValidated?: boolean;
  /** False when the transport answered but the publisher's own clock did not move on; default true. */
  publicationFresh?: boolean;
  /** A validated rolling bulletin restated every live record, still with partial scope. */
  confirmedWindow?: boolean;
  publication?: PublicationFacts;
  skipped?: SkipCounts;
  durationMs?: number;
  error?: string;
  partitions?: { succeeded: number; failed: number; total: number };
  /** sha256 of each decoded response the attempt received; absent when nothing was downloaded. */
  payloadHashes?: readonly string[];
  /** The attempt that came to this: the one a success is accepted from. */
  attemptId?: number;
  /** What of the source the success speaks for; all of it when absent. */
  answered?: PartsAnswered;
}

export interface SourceOperationalStatus {
  source: string;
  lastAttemptAt?: string;
  lastNetworkSuccessAt?: string;
  freshnessDeadline?: string;
  lastPublicationAt?: string;
  publicationRevision: number;
  lastOutcome?: SourcePollOutcome;
  activeEvents?: number;
  lastInserted?: number;
  lastUpdated?: number;
  lastDeleted?: number;
  lastRejected?: number;
  lastSkipped?: SkipCounts;
  lastDurationMs?: number;
  consecutiveFailures: number;
  lastError?: string;
  lastErrorAt?: string;
}

export type SourceStatusReader = () => Promise<Map<string, SourceOperationalStatus>>;

const iso = (value: Date | string | null): string | undefined =>
  value == null ? undefined : new Date(value).toISOString();

/**
 * Updates the source's durable current state with what one attempt came to, and
 * returns how that attempt closes: the caller's transaction ends with it
 * (`guardEffects`). Network
 * validation and publication advance independently; a local skip renews neither.
 * A success is accepted with the timing its attempt was admitted under, or with
 * none of its facts where no attempt backs it. It carries only what the parts
 * that answered state (`answered`): a poll of the live states alone says
 * nothing of the catalogue beside them.
 */
export async function upsertSourceStatus(
  sql: Sql,
  sourceId: string,
  update: SourceStatusUpdate,
): Promise<AttemptTerminal> {
  const attemptedAt = update.attemptAt ?? new Date().toISOString();
  const outcome = update.outcome === "error" ? "failed" : update.outcome;
  const networkValidated = update.networkValidated ?? outcome === "validated_unchanged";
  const fresh = networkValidated && update.publicationFresh !== false;
  // A partial answer proves only the individual updates it actually published.
  const complete =
    fresh &&
    (["changed", "validated_unchanged", "complete_empty"].includes(outcome) ||
      (outcome === "partial" && update.confirmedWindow && update.publication)) &&
    !update.publication?.rejected;
  const { publication } = update;
  const error = update.error ? scrubFeedMessage(update.error).slice(0, 1_000) : undefined;
  const durationMs = update.durationMs == null ? null : Math.max(0, Math.round(update.durationMs));
  const skipped =
    update.skipped && Object.keys(update.skipped).length > 0 ? sql.json(update.skipped) : null;

  const accepted = complete ? await acceptedTiming(sql, update) : undefined;
  const { readings, offers, records } = update.answered ?? {};
  // A held payload's fetch time is not a new acceptance. Keep the completion
  // time and intervals of the poll that actually confirmed this part, even if
  // volatile role clocks were lost. A part never confirmed has already lapsed.
  const never = new Date(0);
  const holdReadings = accepted !== undefined && readings !== undefined;
  const holdOffers = accepted !== undefined && offers !== undefined;
  const holdRecords = accepted !== undefined && records !== undefined;
  const part = (column: string, common: string, answered: string | null | undefined) => {
    const held = sql`conditions.source_status.${sql(column)}`;
    const current = sql`excluded.${sql(column)}`;
    return sql`${sql(column)} = CASE WHEN excluded.accepted_finished_at IS NOT NULL
        AND (conditions.source_status.last_network_success_at IS NULL
          OR excluded.last_network_success_at >= conditions.source_status.last_network_success_at)
        THEN ${
          answered === undefined
            ? current
            : sql`COALESCE(${held}, conditions.source_status.${sql(common)}, ${current})`
        } ELSE ${held} END`;
  };
  await sql`
    INSERT INTO conditions.source_status (
      source, last_attempt_at, last_success_at, last_network_success_at,
      freshness_deadline, last_publication_at, publication_revision, last_outcome,
      accepted_attempt_id, accepted_finished_at, accepted_readings_at, accepted_offers_at,
      accepted_records_at, accepted_readings_cadence_sec, accepted_readings_freshness_window_sec,
      accepted_offers_cadence_sec, accepted_records_cadence_sec, accepted_cadence_sec,
      accepted_slowest_cadence_sec, accepted_freshness_window_sec, last_row_count,
      active_event_count,
      last_inserted, last_updated, last_deleted, last_rejected, last_skipped, last_duration_ms,
      consecutive_failures, last_error, last_error_at, updated_at
    ) VALUES (
      ${sourceId}, ${attemptedAt}, ${fresh ? attemptedAt : null},
      ${networkValidated ? attemptedAt : null},
      ${fresh ? attemptedAt : null}::timestamptz + (${update.freshnessWindowSec} * interval '1 second'),
      ${publication ? attemptedAt : null}, ${publication ? 1 : 0}, ${outcome},
      ${accepted?.attemptId ?? null},
      CASE WHEN ${accepted !== undefined} THEN clock_timestamp() END,
      ${holdReadings ? never : null}, ${holdOffers ? never : null}, ${holdRecords ? never : null},
      ${holdReadings ? 0 : null}, ${holdReadings ? 0 : null},
      ${holdOffers ? 0 : null}, ${holdRecords ? 0 : null},
      ${accepted?.cadenceSec ?? null}, ${accepted?.slowestCadenceSec ?? null},
      ${accepted?.freshnessWindowSec ?? null}, ${publication?.rowCount ?? null},
      ${publication?.activeEvents ?? null}, ${publication?.inserted ?? null},
      ${publication?.updated ?? null}, ${publication?.deleted ?? null},
      ${publication?.rejected ?? null}, ${skipped}, ${durationMs}, ${outcome === "failed" ? 1 : 0},
      ${error ?? null}, ${error ? attemptedAt : null}, now()
    )
    ON CONFLICT (source) DO UPDATE SET
      last_attempt_at = GREATEST(conditions.source_status.last_attempt_at, excluded.last_attempt_at),
      last_outcome = CASE WHEN excluded.last_attempt_at >= conditions.source_status.last_attempt_at
        THEN excluded.last_outcome ELSE conditions.source_status.last_outcome END,
      last_duration_ms = CASE WHEN excluded.last_attempt_at >= conditions.source_status.last_attempt_at
        THEN excluded.last_duration_ms ELSE conditions.source_status.last_duration_ms END,
      last_network_success_at = CASE WHEN excluded.last_network_success_at IS NOT NULL
        AND (conditions.source_status.last_network_success_at IS NULL
          OR excluded.last_network_success_at >= conditions.source_status.last_network_success_at)
        THEN excluded.last_network_success_at ELSE conditions.source_status.last_network_success_at END,
      last_success_at = CASE WHEN excluded.last_success_at IS NOT NULL
        AND (conditions.source_status.last_network_success_at IS NULL
          OR excluded.last_network_success_at >= conditions.source_status.last_network_success_at)
        THEN excluded.last_success_at ELSE conditions.source_status.last_success_at END,
      freshness_deadline = CASE WHEN excluded.last_success_at IS NOT NULL
        AND (conditions.source_status.last_network_success_at IS NULL
          OR excluded.last_network_success_at >= conditions.source_status.last_network_success_at)
        THEN excluded.freshness_deadline ELSE conditions.source_status.freshness_deadline END,
      accepted_attempt_id = CASE WHEN excluded.accepted_finished_at IS NOT NULL
        AND (conditions.source_status.last_network_success_at IS NULL
          OR excluded.last_network_success_at >= conditions.source_status.last_network_success_at)
        THEN excluded.accepted_attempt_id
        ELSE conditions.source_status.accepted_attempt_id END,
      accepted_finished_at = CASE WHEN excluded.accepted_finished_at IS NOT NULL
        AND (conditions.source_status.last_network_success_at IS NULL
          OR excluded.last_network_success_at >= conditions.source_status.last_network_success_at)
        THEN excluded.accepted_finished_at
        ELSE conditions.source_status.accepted_finished_at END,
      ${part("accepted_readings_at", "accepted_finished_at", readings)},
      ${part("accepted_readings_cadence_sec", "accepted_cadence_sec", readings)},
      ${part("accepted_readings_freshness_window_sec", "accepted_freshness_window_sec", readings)},
      ${part("accepted_offers_at", "accepted_finished_at", offers)},
      ${part("accepted_offers_cadence_sec", "accepted_slowest_cadence_sec", offers)},
      ${part("accepted_records_at", "accepted_finished_at", records)},
      ${part("accepted_records_cadence_sec", "accepted_slowest_cadence_sec", records)},
      accepted_cadence_sec = CASE WHEN excluded.accepted_finished_at IS NOT NULL
        AND (conditions.source_status.last_network_success_at IS NULL
          OR excluded.last_network_success_at >= conditions.source_status.last_network_success_at)
        THEN excluded.accepted_cadence_sec
        ELSE conditions.source_status.accepted_cadence_sec END,
      accepted_slowest_cadence_sec = CASE WHEN excluded.accepted_finished_at IS NOT NULL
        AND (conditions.source_status.last_network_success_at IS NULL
          OR excluded.last_network_success_at >= conditions.source_status.last_network_success_at)
        THEN excluded.accepted_slowest_cadence_sec
        ELSE conditions.source_status.accepted_slowest_cadence_sec END,
      accepted_freshness_window_sec = CASE WHEN excluded.accepted_finished_at IS NOT NULL
        AND (conditions.source_status.last_network_success_at IS NULL
          OR excluded.last_network_success_at >= conditions.source_status.last_network_success_at)
        THEN excluded.accepted_freshness_window_sec
        ELSE conditions.source_status.accepted_freshness_window_sec END,
      fresh_since = CASE WHEN excluded.accepted_finished_at IS NOT NULL AND excluded.accepted_readings_at IS NULL
        AND (conditions.source_status.last_network_success_at IS NULL
          OR excluded.last_network_success_at >= conditions.source_status.last_network_success_at)
        THEN CASE
          WHEN conditions.source_status.accepted_finished_at IS NULL THEN NULL
          WHEN COALESCE(conditions.source_status.accepted_readings_at,
                        conditions.source_status.accepted_finished_at) + make_interval(
                 secs => COALESCE(conditions.source_status.accepted_readings_freshness_window_sec,
                                  conditions.source_status.accepted_freshness_window_sec))
               >= excluded.accepted_finished_at THEN conditions.source_status.fresh_since
          ELSE excluded.accepted_finished_at END
        ELSE conditions.source_status.fresh_since END,
      last_publication_at = CASE WHEN excluded.last_publication_at IS NOT NULL
        AND (conditions.source_status.last_publication_at IS NULL
          OR excluded.last_publication_at >= conditions.source_status.last_publication_at)
        THEN excluded.last_publication_at ELSE conditions.source_status.last_publication_at END,
      publication_revision = conditions.source_status.publication_revision + CASE
        WHEN excluded.last_publication_at IS NOT NULL
          AND (conditions.source_status.last_publication_at IS NULL
            OR excluded.last_publication_at >= conditions.source_status.last_publication_at)
        THEN 1 ELSE 0 END,
      last_row_count = CASE WHEN excluded.last_publication_at IS NOT NULL
        AND (conditions.source_status.last_publication_at IS NULL
          OR excluded.last_publication_at >= conditions.source_status.last_publication_at)
        THEN excluded.last_row_count ELSE conditions.source_status.last_row_count END,
      active_event_count = CASE WHEN excluded.last_publication_at IS NOT NULL
        AND (conditions.source_status.last_publication_at IS NULL
          OR excluded.last_publication_at >= conditions.source_status.last_publication_at)
        THEN excluded.active_event_count ELSE conditions.source_status.active_event_count END,
      last_inserted = CASE WHEN excluded.last_publication_at IS NOT NULL
        AND (conditions.source_status.last_publication_at IS NULL OR excluded.last_publication_at >= conditions.source_status.last_publication_at)
        THEN excluded.last_inserted ELSE conditions.source_status.last_inserted END,
      last_updated = CASE WHEN excluded.last_publication_at IS NOT NULL
        AND (conditions.source_status.last_publication_at IS NULL OR excluded.last_publication_at >= conditions.source_status.last_publication_at)
        THEN excluded.last_updated ELSE conditions.source_status.last_updated END,
      last_deleted = CASE WHEN excluded.last_publication_at IS NOT NULL
        AND (conditions.source_status.last_publication_at IS NULL OR excluded.last_publication_at >= conditions.source_status.last_publication_at)
        THEN excluded.last_deleted ELSE conditions.source_status.last_deleted END,
      last_rejected = CASE WHEN excluded.last_publication_at IS NOT NULL
        AND (conditions.source_status.last_publication_at IS NULL OR excluded.last_publication_at >= conditions.source_status.last_publication_at)
        THEN excluded.last_rejected ELSE conditions.source_status.last_rejected END,
      last_skipped = CASE WHEN excluded.last_network_success_at IS NOT NULL
        AND excluded.last_outcome IN ('changed', 'complete_empty', 'validated_unchanged', 'partial')
        AND (conditions.source_status.last_network_success_at IS NULL
          OR excluded.last_network_success_at >= conditions.source_status.last_network_success_at)
        THEN excluded.last_skipped ELSE conditions.source_status.last_skipped END,
      consecutive_failures = CASE
        WHEN excluded.last_attempt_at < conditions.source_status.last_attempt_at THEN conditions.source_status.consecutive_failures
        WHEN excluded.last_outcome = 'failed' THEN conditions.source_status.consecutive_failures + 1
        WHEN excluded.last_network_success_at IS NOT NULL THEN 0
        ELSE conditions.source_status.consecutive_failures END,
      last_error = CASE
        WHEN excluded.last_attempt_at < conditions.source_status.last_attempt_at THEN conditions.source_status.last_error
        WHEN excluded.last_error IS NOT NULL THEN excluded.last_error
        WHEN excluded.last_network_success_at IS NOT NULL THEN NULL
        ELSE conditions.source_status.last_error END,
      last_error_at = CASE
        WHEN excluded.last_attempt_at < conditions.source_status.last_attempt_at THEN conditions.source_status.last_error_at
        WHEN excluded.last_error IS NOT NULL THEN excluded.last_attempt_at
        WHEN excluded.last_network_success_at IS NOT NULL THEN NULL
        ELSE conditions.source_status.last_error_at END,
      updated_at = now()
  `;
  // Only a handback needs the group locks. The last accepted poll of any
  // local alias can finish it for every name, including those only a peer uses.
  if (accepted !== undefined) {
    await sql`SELECT conditions.settle_authority(a.source_id, clock_timestamp())
      FROM conditions.source_authority a
      WHERE a.source_id = ${sourceId} AND a.origin IS NULL AND EXISTS (
        SELECT FROM conditions.source_authority s
        WHERE s.logical_id = a.logical_id AND s.shown_generation < s.generation)`;
  }
  // A publication is the shrink tripwire's new baseline: a shrink pending
  // against the last one no longer stands. A not-modified answer restates
  // the last accepted one, which a poll stating a shrink never is.
  if (publication || outcome === "validated_unchanged") {
    await clearShrink(sql, sourceId, "records");
  }
  if (outcome === "validated_unchanged") {
    await clearShrink(sql, sourceId, "series");
  }
  return {
    outcome,
    ...(update.acceptedPolls ? { acceptedPolls: update.acceptedPolls } : {}),
    networkValidated,
    published: publication != null,
    activeEvents: publication?.activeEvents ?? null,
    inserted: publication?.inserted ?? null,
    updated: publication?.updated ?? null,
    deleted: publication?.deleted ?? null,
    rejected: publication?.rejected ?? null,
    durationMs,
    partitions: update.partitions ?? null,
    error: error ?? null,
    payloadHashes: update.payloadHashes ?? null,
  };
}

/** The timing a success is accepted with: its attempt's own, however the feed is configured by now. */
async function acceptedTiming(sql: Sql, update: SourceStatusUpdate) {
  if (update.attemptId === undefined) return undefined;
  const [row] = await sql<
    {
      cadence_sec: number | null;
      slowest_cadence_sec: number | null;
      freshness_window_sec: number | null;
    }[]
  >`SELECT cadence_sec, slowest_cadence_sec, freshness_window_sec
      FROM conditions.source_poll_attempt WHERE id = ${update.attemptId}`;
  if (row?.cadence_sec == null) return undefined;
  return {
    attemptId: update.attemptId,
    cadenceSec: row.cadence_sec,
    slowestCadenceSec: row.slowest_cadence_sec ?? row.cadence_sec,
    freshnessWindowSec: row.freshness_window_sec ?? update.freshnessWindowSec,
  };
}

/**
 * Closes admitted work that published nothing with what it came to: a
 * not-modified answer, an empty or partial one, a failure. One transaction, which
 * commits only while the work's authority holds, as a publication's does.
 */
export async function recordAttempt(
  { permit, close }: Pick<Work, "permit" | "close">,
  update: Omit<SourceStatusUpdate, "attemptId">,
): Promise<void> {
  await close(async (tx) => {
    const spent = spentBy(permit);
    const measure =
      spent.storage &&
      (update.outcome === "validated_unchanged" || update.outcome === "complete_empty");
    // A failed fetch still writes its status. Preserve an earlier publication's WAL on rollback.
    if (spent.storage && (measure || spent.requests > 0) && spent.walFrom === null) {
      const [row] = await tx<{ lsn: string }[]>`SELECT pg_current_wal_insert_lsn()::text AS lsn`;
      spent.walFrom = row?.lsn ?? null;
    }
    if (measure) await spent.storage?.hold(tx);
    const terminal = await upsertSourceStatus(tx, permit.sourceId, {
      ...update,
      attemptId: permit.attemptId,
    });
    if (measure) {
      await spent.storage?.finish(
        tx,
        terminal,
        update.publicationFresh !== false &&
          terminal.error === null &&
          skippedRecords(update.skipped ?? {}) === 0,
      );
    }
    return terminal;
  });
}

/**
 * Records a fact about a feed's tick that began no work: it was skipped, or lacks
 * a credential. It leaves a closed attempt of its own, and commits only while
 * the process holds its role.
 */
export async function recordUnpolled(
  sql: postgres.Sql,
  owner: RoleOwner,
  sourceId: string,
  update: Omit<SourceStatusUpdate, "attemptId"> & {
    outcome: "skipped_overlap" | "missing_configuration" | "held";
  },
): Promise<void> {
  const at = update.attemptAt ?? new Date().toISOString();
  await sql.begin(async (tx) => {
    const { error } = await upsertSourceStatus(tx, sourceId, {
      ...update,
      attemptAt: at,
      networkValidated: false,
    });
    await tx`
      INSERT INTO conditions.source_poll_attempt
        (source, attempted_at, finished_at, outcome, network_validated, role, incarnation, error)
      VALUES (${sourceId}, ${at}, clock_timestamp(), ${update.outcome}, false, ${owner.role},
              ${owner.incarnation}, ${error})`;
    await guardRole(tx, owner);
  });
}

/**
 * How long poll attempts are kept. An observation history row names the raw
 * payload it was read from through its attempt (`fetch_id` + position in
 * `payload_hashes`), so attempts outlive the longest finite raw history
 * (30 days); keep-everything series carry the payload hash themselves.
 */
const POLL_ATTEMPT_RETENTION_DAYS = 31;

/** Prune one bounded batch independently of source publication transactions.
 * Skip locked rows so concurrent maintenance workers never wait on each other. */
export async function pruneSourcePollAttempts(
  sql: postgres.Sql,
  options: { now?: string; batchSize?: number } = {},
): Promise<{ deleted: number }> {
  const batchSize = options.batchSize ?? 10_000;
  if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > 10_000) {
    throw new RangeError("source-poll retention batchSize must be an integer from 1 to 10000");
  }
  const now = new Date(options.now ?? new Date().toISOString());
  const cutoff = new Date(now.getTime() - POLL_ATTEMPT_RETENTION_DAYS * 86_400_000).toISOString();
  const rows = await sql.begin(
    (tx) => tx<{ id: string }[]>`
    WITH expired AS (
      SELECT id FROM conditions.source_poll_attempt
      WHERE attempted_at < ${cutoff}::timestamptz
      ORDER BY attempted_at, id
      LIMIT ${batchSize}
      FOR UPDATE SKIP LOCKED
    )
    DELETE FROM conditions.source_poll_attempt attempt
    USING expired WHERE attempt.id = expired.id
    RETURNING attempt.id
  `,
  );
  return { deleted: rows.length };
}

/** The accepted record baseline. Failed and withheld attempts do not advance it. */
export async function lastPublication(sql: Sql, sourceId: string) {
  const [row] = await sql<
    { last_row_count: number | null; publication_revision: string | number }[]
  >`
    SELECT last_row_count, publication_revision FROM conditions.source_status WHERE source = ${sourceId}
  `;
  return { count: row?.last_row_count ?? null, revision: row?.publication_revision ?? null };
}

export async function readSourceOperationalStatus(
  sql: Sql,
): Promise<Map<string, SourceOperationalStatus>> {
  const rows = await sql<
    {
      source: string;
      last_attempt_at: Date | string | null;
      last_network_success_at: Date | string | null;
      freshness_deadline: Date | string | null;
      last_publication_at: Date | string | null;
      publication_revision: number | string;
      last_outcome: SourcePollOutcome | null;
      active_event_count: number | null;
      last_inserted: number | null;
      last_updated: number | null;
      last_deleted: number | null;
      last_rejected: number | null;
      last_skipped: SkipCounts | null;
      last_duration_ms: number | null;
      consecutive_failures: number;
      last_error: string | null;
      last_error_at: Date | string | null;
    }[]
  >`
    SELECT source, last_attempt_at, last_network_success_at, freshness_deadline,
      last_publication_at, publication_revision, last_outcome, active_event_count,
      last_inserted, last_updated, last_deleted, last_rejected, last_skipped, last_duration_ms,
      consecutive_failures, last_error, last_error_at FROM conditions.source_status
  `;
  return new Map(
    rows.map((row) => [
      row.source,
      {
        source: row.source,
        ...(iso(row.last_attempt_at) ? { lastAttemptAt: iso(row.last_attempt_at) } : {}),
        ...(iso(row.last_network_success_at)
          ? { lastNetworkSuccessAt: iso(row.last_network_success_at) }
          : {}),
        ...(iso(row.freshness_deadline) ? { freshnessDeadline: iso(row.freshness_deadline) } : {}),
        ...(iso(row.last_publication_at)
          ? { lastPublicationAt: iso(row.last_publication_at) }
          : {}),
        publicationRevision: Number(row.publication_revision),
        ...(row.last_outcome ? { lastOutcome: row.last_outcome } : {}),
        ...(row.active_event_count != null ? { activeEvents: row.active_event_count } : {}),
        ...(row.last_inserted != null ? { lastInserted: row.last_inserted } : {}),
        ...(row.last_updated != null ? { lastUpdated: row.last_updated } : {}),
        ...(row.last_deleted != null ? { lastDeleted: row.last_deleted } : {}),
        ...(row.last_rejected != null ? { lastRejected: row.last_rejected } : {}),
        ...(row.last_skipped ? { lastSkipped: row.last_skipped } : {}),
        ...(row.last_duration_ms != null ? { lastDurationMs: row.last_duration_ms } : {}),
        consecutiveFailures: row.consecutive_failures,
        ...(row.last_error ? { lastError: row.last_error } : {}),
        ...(iso(row.last_error_at) ? { lastErrorAt: iso(row.last_error_at) } : {}),
      },
    ]),
  );
}
