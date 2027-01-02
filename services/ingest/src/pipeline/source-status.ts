import type { UnlicensedSource } from "@openconditions/importer-contract";
import type { SkipCounts } from "@openconditions/ingest-framework";
import { clearShrink } from "@openconditions/storage";
import type postgres from "postgres";
import type { FeedSchedule } from "../acquisition/execution.js";
import type { RoleOwner } from "../authority/lease.js";
import { type AttemptTerminal, guardRole } from "../authority/permit.js";
import { spentBy } from "../authority/spent.js";
import type { Work } from "../authority/work.js";
import type { HoldReason } from "../capacity/reservations.js";
import { scrubFeedMessage } from "../feed-error.js";
import type { Heard } from "./heard.js";
import { type Part, standsSec } from "./roles.js";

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

export interface PublicationFacts {
  /** The parts it wrote: what the sweep ended of them is back for each endpoint it read (`Heard.read`). */
  wrote: readonly Part[];
  activeEvents: number;
  /** Every record the source publishes now, its sites as well as its events. */
  rowCount: number;
  inserted: number;
  updated: number;
  deleted: number;
  rejected: number;
}

/** The parts of a source the sweep can end as a whole: its records, and its offers. */
export type SweptParts = Partial<Record<"records" | "offers", boolean>>;

export interface SourceStatusUpdate {
  freshnessWindowSec: number;
  outcome: SourcePollOutcome | "error";
  attemptAt?: string;
  /** What a poll of the outcome `held` waits for. */
  held?: HoldReason;
  networkValidated?: boolean;
  publication?: PublicationFacts;
  skipped?: SkipCounts;
  /** The sources left out for their licence; absent from a poll that read no licences, which leaves the last ones standing. */
  unlicensedSources?: readonly UnlicensedSource[];
  durationMs?: number;
  error?: string;
  partitions?: { succeeded: number; failed: number; total: number };
  /** sha256 of each decoded response the attempt received; absent when nothing was downloaded. */
  payloadHashes?: readonly string[];
  /** What the poll accepted of its endpoints; absent, nothing: it failed, was refused or left out. */
  heard?: Heard;
}

export interface SourceOperationalStatus {
  source: string;
  lastAttemptAt?: string;
  lastNetworkSuccessAt?: string;
  freshnessDeadline?: string;
  lastPublicationAt?: string;
  publicationRevision: number;
  lastOutcome?: SourcePollOutcome;
  /** What it waits for, where the last poll was `held`. */
  heldReason?: HoldReason;
  activeEvents?: number;
  lastInserted?: number;
  lastUpdated?: number;
  lastDeleted?: number;
  lastRejected?: number;
  lastSkipped?: SkipCounts;
  /** Sources of an aggregator whose records are left out for the licence they state, or for stating none. */
  unlicensedSources?: UnlicensedSource[];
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
 * (`guardEffects`), and the account of its endpoints with that. Network
 * validation and publication advance independently; a local skip renews neither.
 *
 * What the poll heard decides, never a count: a record that was skipped or rejected
 * says nothing of the others, and the one it was to replace lapses by itself
 * (`carriedUntil`). The source is fresh by the last poll that heard how things stand, or,
 * while no such poll of it was ever accepted, by the last success. That is for no longer
 * than its records are served.
 *
 * Of a source that is read on demand it says how the last cell went, and no record goes by
 * it: each stands until its own expiry, whatever became of the other cells.
 */
export async function upsertSourceStatus(
  sql: Sql,
  sourceId: string,
  update: SourceStatusUpdate,
  schedule?: FeedSchedule,
): Promise<AttemptTerminal> {
  const attemptedAt = update.attemptAt ?? new Date().toISOString();
  const outcome = update.outcome === "error" ? "failed" : update.outcome;
  const networkValidated = update.networkValidated ?? outcome === "validated_unchanged";
  const { publication, heard } = update;
  const fresh = networkValidated && heard?.states === "heard";
  const confirmed = fresh && heard.parts.readings.length > 0;
  const error = update.error ? scrubFeedMessage(update.error).slice(0, 1_000) : undefined;
  const durationMs = update.durationMs == null ? null : Math.max(0, Math.round(update.durationMs));
  const skipped =
    update.skipped && Object.keys(update.skipped).length > 0 ? sql.json(update.skipped) : null;
  const freshSec = Math.min(
    update.freshnessWindowSec,
    schedule ? standsSec("records", schedule.renewal.records) : Infinity,
  );
  await sql`
    INSERT INTO conditions.source_status (
      source, last_attempt_at, last_success_at, last_network_success_at,
      freshness_deadline, last_publication_at, publication_revision, last_outcome, held_reason,
      last_row_count, active_event_count,
      last_inserted, last_updated, last_deleted, last_rejected, last_skipped, unlicensed_sources,
      last_duration_ms, consecutive_failures, last_error, last_error_at, updated_at
    ) VALUES (
      ${sourceId}, ${attemptedAt}, ${fresh ? attemptedAt : null},
      ${networkValidated ? attemptedAt : null},
      ${fresh ? attemptedAt : null}::timestamptz + (${freshSec} * interval '1 second'),
      ${publication ? attemptedAt : null}, ${publication ? 1 : 0}, ${outcome}, ${update.held ?? null},
      ${publication?.rowCount ?? null},
      ${publication?.activeEvents ?? null}, ${publication?.inserted ?? null},
      ${publication?.updated ?? null}, ${publication?.deleted ?? null},
      ${publication?.rejected ?? null}, ${skipped},
      ${update.unlicensedSources ? sql.json(update.unlicensedSources as never) : null}, ${durationMs}, ${outcome === "failed" ? 1 : 0},
      ${error ?? null}, ${error ? attemptedAt : null}, now()
    )
    ON CONFLICT (source) DO UPDATE SET
      last_attempt_at = GREATEST(conditions.source_status.last_attempt_at, excluded.last_attempt_at),
      last_outcome = CASE WHEN excluded.last_attempt_at >= conditions.source_status.last_attempt_at
        THEN excluded.last_outcome ELSE conditions.source_status.last_outcome END,
      held_reason = CASE WHEN excluded.last_attempt_at >= conditions.source_status.last_attempt_at
        THEN excluded.held_reason ELSE conditions.source_status.held_reason END,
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
        AND (${confirmed} OR NOT EXISTS (
          SELECT 1 FROM conditions.source_endpoint
           WHERE source_id = excluded.source AND fresh_until > 'epoch'))
        AND (conditions.source_status.last_network_success_at IS NULL
          OR excluded.last_network_success_at >= conditions.source_status.last_network_success_at)
        THEN excluded.freshness_deadline ELSE conditions.source_status.freshness_deadline END,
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
      unlicensed_sources = CASE WHEN excluded.unlicensed_sources IS NOT NULL
        AND (conditions.source_status.last_attempt_at IS NULL
          OR excluded.last_attempt_at >= conditions.source_status.last_attempt_at)
        THEN excluded.unlicensed_sources ELSE conditions.source_status.unlicensed_sources END,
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
  // What is held back is no longer in doubt once an endpoint it is read from gave an answer
  // that is believed: one that was published, or one that is unchanged since. What another
  // endpoint said meanwhile tells nothing of it, nor does an earlier answer read again.
  const believed = (part: Part) =>
    heard !== undefined &&
    !heard.waiting.includes(part) &&
    heard.parts[part].some((role) => heard.answered.includes(role));
  const unchanged = outcome === "validated_unchanged";
  if ((publication || unchanged) && believed("records")) {
    await clearShrink(sql, sourceId, "records");
  }
  // A publication of live states has judged them itself.
  if (unchanged && believed("readings")) await clearShrink(sql, sourceId, "series");
  return {
    outcome,
    ...(heard ? { heard } : {}),
    // An empty answer that was read whole says that there is nothing to write.
    wrote: publication?.wrote ?? (outcome === "complete_empty" ? ["offers", "records"] : []),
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

/**
 * Which parts of a source the sweep ended since they were last published. Waits
 * for a sweep that is ending them, so a poll whose attempt is open knows before
 * it asks for anything; a later one finds that attempt.
 */
export async function sweptParts(sql: postgres.Sql, sourceId: string): Promise<SweptParts> {
  const rows = await sql<{ ended: (keyof SweptParts)[] }[]>`
    SELECT ended FROM conditions.source_endpoint WHERE source_id = ${sourceId}
     ORDER BY role FOR SHARE`;
  return Object.fromEntries(rows.flatMap(({ ended }) => ended.map((part) => [part, true])));
}

/**
 * Closes admitted work that published nothing with what it came to: a
 * not-modified answer, an empty or partial one, a failure. One transaction, which
 * commits only while the work's authority holds, as a publication's does.
 */
export async function recordAttempt(
  { permit, close }: Pick<Work, "permit" | "close">,
  update: SourceStatusUpdate,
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
    const terminal = await upsertSourceStatus(tx, permit.sourceId, update, permit.schedule);
    if (measure) {
      await spent.storage?.finish(
        tx,
        terminal,
        update.heard?.states === "heard" && terminal.error === null,
      );
    }
    return terminal;
  });
}

/**
 * Records a fact about a feed's tick that began no work: it was skipped, or lacks
 * a credential. It leaves a closed attempt of its own, and commits only while
 * the process holds its role. A tick that met a running poll leaves the source's
 * status to that poll, which began before it and would count as the older word.
 */
export async function recordUnpolled(
  sql: postgres.Sql,
  owner: RoleOwner,
  sourceId: string,
  update: SourceStatusUpdate & {
    outcome: "skipped_overlap" | "missing_configuration" | "held";
  },
): Promise<void> {
  const at = update.attemptAt ?? new Date().toISOString();
  await sql.begin(async (tx) => {
    const error =
      update.outcome === "skipped_overlap"
        ? null
        : (
            await upsertSourceStatus(tx, sourceId, {
              ...update,
              attemptAt: at,
              networkValidated: false,
            })
          ).error;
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
  const [row] = await sql<{ last_row_count: number | null; last_rejected: number | null }[]>`
    SELECT last_row_count, last_rejected
      FROM conditions.source_status WHERE source = ${sourceId}
  `;
  return {
    count: row?.last_row_count ?? null,
    /** How many records of it nobody could read or store. */
    unread: row?.last_rejected ?? 0,
  };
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
      held_reason: HoldReason | null;
      active_event_count: number | null;
      last_inserted: number | null;
      last_updated: number | null;
      last_deleted: number | null;
      last_rejected: number | null;
      last_skipped: SkipCounts | null;
      unlicensed_sources: UnlicensedSource[] | null;
      last_duration_ms: number | null;
      consecutive_failures: number;
      last_error: string | null;
      last_error_at: Date | string | null;
    }[]
  >`
    SELECT source, last_attempt_at, last_network_success_at, freshness_deadline,
      last_publication_at, publication_revision, last_outcome, held_reason, active_event_count,
      last_inserted, last_updated, last_deleted, last_rejected, last_skipped, unlicensed_sources,
      last_duration_ms, consecutive_failures, last_error, last_error_at FROM conditions.source_status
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
        ...(row.held_reason ? { heldReason: row.held_reason } : {}),
        ...(row.active_event_count != null ? { activeEvents: row.active_event_count } : {}),
        ...(row.last_inserted != null ? { lastInserted: row.last_inserted } : {}),
        ...(row.last_updated != null ? { lastUpdated: row.last_updated } : {}),
        ...(row.last_deleted != null ? { lastDeleted: row.last_deleted } : {}),
        ...(row.last_rejected != null ? { lastRejected: row.last_rejected } : {}),
        ...(row.last_skipped ? { lastSkipped: row.last_skipped } : {}),
        ...(row.unlicensed_sources?.length ? { unlicensedSources: row.unlicensed_sources } : {}),
        ...(row.last_duration_ms != null ? { lastDurationMs: row.last_duration_ms } : {}),
        consecutiveFailures: row.consecutive_failures,
        ...(row.last_error ? { lastError: row.last_error } : {}),
        ...(iso(row.last_error_at) ? { lastErrorAt: iso(row.last_error_at) } : {}),
      },
    ]),
  );
}
