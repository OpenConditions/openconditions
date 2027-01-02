/**
 * Feed-arrives-later cross-validation. The landing hook only sees the feeds
 * that exist when a crowd report lands; a feed that publishes the same event
 * minutes later would never validate it. The sweep re-runs
 * {@link crossValidateAgainstFeeds} for every live, not yet routing-eligible
 * crowd report on a schedule, bounded per cycle so a burst of reports cannot
 * starve the service. {@link withdrawLapsedMatches} is the way back: a report
 * rests on an official situation for no longer than that one stands.
 */

import type { Registry } from "@openconditions/model";
import type postgres from "postgres";
import { confirmingClauses } from "../crowd.js";
import { applyExternalResolution } from "../reputation/resolve.js";
import { crossValidateAgainstFeeds as defaultCrossValidate } from "./crossValidate.js";
import { crossValidateObservation as defaultCrossValidateObservation } from "./crossValidateObservation.js";

type Sql = postgres.Sql;

/** At most this many candidates per cycle; the rest wait for the next one. */
const DEFAULT_SWEEP_MAX_BATCH = 500;

export interface SweepCrossValidateDeps {
  crossValidateAgainstFeeds?: typeof defaultCrossValidate;
  maxBatch?: number;
  log?: (message: string) => void;
}

export interface SweepResult {
  scanned: number;
  routed: number;
}

/** This instance's live reports not routed yet; one whose reporter is gone has nobody to train. */
const candidateFilter = (sql: Sql, now: string) => sql`
    origin = 'crowd'
    AND tombstoned_at IS NULL
    AND routing_eligible = false
    AND record #>> '{provenance,reporter,keyId}' IS NOT NULL
    AND expires_at > ${now}`;

type Queue = "situation" | "observation";
interface Candidate {
  id: string;
  priority: string;
  tie: string;
}

// Each pool has two independent sweeps. Keep the last sort key, not an
// offset: a routed or expired row can disappear between ticks. Text preserves
// the database timestamp precision and bigint series ids across the round trip.
const cursors = new WeakMap<Sql, Partial<Record<Queue, Candidate>>>();

async function nextBatch(sql: Sql, which: Queue, now: string, limit: number) {
  const positions = cursors.get(sql) ?? {};
  cursors.set(sql, positions);
  const after = positions[which];
  const reading = which === "observation";
  const priority =
    which === "situation" ? sql`COALESCE(valid_from, 'infinity'::timestamptz)` : sql`expires_at`;
  const tie = reading ? sql`series_id` : sql`id`;
  const id = reading ? sql`crowd_record_id` : sql`id`;
  const candidates = reading
    ? sql`FROM conditions.observation_latest
          WHERE source_id = 'crowd' AND expires_at > ${now}
            AND evidence_state IN ('self_reported', 'corroborated')
            AND reading #>> '{provenance,reporter,keyId}' IS NOT NULL`
    : sql`FROM conditions.situation WHERE ${candidateFilter(sql, now)}`;
  // Put the unvisited suffix first, wrapping to the start in the same query.
  const wrap =
    after === undefined
      ? sql``
      : sql`(${priority}, ${tie}) <= (${after.priority}::timestamptz, ${after.tie}),`;
  const rows = await sql<Candidate[]>`
    SELECT ${id} AS id, ${priority}::text AS priority, ${tie}::text AS tie
    ${candidates}
    ORDER BY ${wrap} ${priority}, ${tie}
    LIMIT ${limit + 1}`;
  const overflow = rows.length > limit;
  const batch = overflow ? rows.slice(0, limit) : rows;
  positions[which] = overflow ? batch.at(-1) : undefined;
  return { batch, overflow };
}

/** Cross-validate this instance's own live crowd reports against its feeds, oldest report first. */
export async function sweepCrossValidate(
  sql: Sql,
  registry: Registry,
  now: string,
  deps: SweepCrossValidateDeps = {},
): Promise<SweepResult> {
  const crossValidate = deps.crossValidateAgainstFeeds ?? defaultCrossValidate;
  const maxBatch = deps.maxBatch ?? DEFAULT_SWEEP_MAX_BATCH;
  const log = deps.log ?? (() => {});
  const { batch, overflow } = await nextBatch(sql, "situation", now, maxBatch);
  if (overflow) {
    const [{ n: total } = { n: batch.length }] = await sql<{ n: number }[]>`
      SELECT count(*)::int AS n FROM conditions.situation WHERE ${candidateFilter(sql, now)}`;
    log(
      `[cross-validate-sweep] candidate batch capped at ${maxBatch}; ` +
        `deferring ${total - maxBatch} candidate(s) to a later cycle`,
    );
  }

  let scanned = 0;
  let routed = 0;
  for (const { id } of batch) {
    scanned += 1;
    try {
      if ((await crossValidate(sql, registry, id, now)) !== null) routed += 1;
    } catch (err) {
      log(`[cross-validate-sweep] candidate ${id} failed: ${String(err)}`);
    }
  }
  return { scanned, routed };
}

/**
 * Takes the official confirmation back from this instance's live reports whose
 * official situation ended, was cancelled, was erased (which leaves the match
 * without its name) or is no longer carried by its source.
 * What else speaks for the report stays, a reviewer's word and other reporters
 * with the lifetime they give it. Returns how many it took back.
 */
export async function withdrawLapsedMatches(
  sql: Sql,
  registry: Registry,
  now: string,
  { log = () => {} }: { log?: (message: string) => void } = {},
): Promise<number> {
  const lapsed = await sql.unsafe<{ report: string; id: string | null; sourceId: string }[]>(
    `SELECT r.id AS report, match.id, match."sourceId"
       FROM conditions.situation r
      CROSS JOIN LATERAL (
        SELECT e.details #>> '{matchedRecord,id}' AS id, e.source_id AS "sourceId",
               e.details ->> 'outcome' AS outcome
          FROM conditions.report_evidence e
         WHERE e.record_class = 'situation' AND e.record_id = r.id
           AND e.evidence_kind = 'official_match'
         ORDER BY e.occurred_at DESC, e.id DESC LIMIT 1) match
      WHERE r.origin = 'crowd' AND r.routing_eligible AND r.tombstoned_at IS NULL
        AND r.expires_at > $1::timestamptz AND match.outcome = 'confirmed'
        AND NOT EXISTS (SELECT 1 FROM conditions.situation s
                         WHERE s.id = match.id AND ${confirmingClauses("s", "$1").join(" AND ")})
      ORDER BY r.id LIMIT ${DEFAULT_SWEEP_MAX_BATCH}`,
    [now],
  );
  let withdrawn = 0;
  for (const { report, id, sourceId } of lapsed) {
    const matched = id === null ? {} : { matchedRecord: { class: "situation", id, sourceId } };
    try {
      await applyExternalResolution(
        sql,
        registry,
        report,
        { source: "official", outcome: "withdrawn", ...matched },
        now,
      );
      withdrawn += 1;
    } catch (err) {
      log(`[cross-validate-sweep] withdrawal from ${report} failed: ${String(err)}`);
    }
  }
  return withdrawn;
}

export interface SweepObservationDeps {
  crossValidateObservation?: typeof defaultCrossValidateObservation;
  maxBatch?: number;
  log?: (message: string) => void;
}

/**
 * Cross-validate this instance's live, unsettled crowd readings against its
 * feed readings: a feed that publishes the same reading after the report,
 * while it is alive, resolves it then. Soonest-expiring first, bounded per
 * cycle as the situation sweep is.
 */
export async function sweepCrossValidateObservations(
  sql: Sql,
  registry: Registry,
  now: string,
  deps: SweepObservationDeps = {},
): Promise<SweepResult> {
  const crossValidate = deps.crossValidateObservation ?? defaultCrossValidateObservation;
  const maxBatch = deps.maxBatch ?? DEFAULT_SWEEP_MAX_BATCH;
  const log = deps.log ?? (() => {});
  const { batch: rows } = await nextBatch(sql, "observation", now, maxBatch);
  let routed = 0;
  for (const { id } of rows) {
    try {
      if ((await crossValidate(sql, registry, id, now)) !== null) routed += 1;
    } catch (err) {
      log(`[observation-cross-validate-sweep] candidate ${id} failed: ${String(err)}`);
    }
  }
  return { scanned: rows.length, routed };
}

/** The sweep runs unless `OPENCONDITIONS_CROSS_VALIDATE_SWEEP=off`. */
export function isCrossValidateSweepEnabled(env: Record<string, string | undefined>): boolean {
  return env["OPENCONDITIONS_CROSS_VALIDATE_SWEEP"] !== "off";
}

/** Wrap a job so a cycle that is still running makes the next tick a no-op. */
export function singleFlight(run: () => Promise<void>): () => Promise<void> {
  let running = false;
  return async () => {
    if (running) return;
    running = true;
    try {
      await run();
    } finally {
      running = false;
    }
  };
}
