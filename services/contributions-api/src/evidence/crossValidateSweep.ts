/**
 * Feed-arrives-later cross-validation. The landing hook only sees the feeds
 * that exist when a crowd report lands; a feed that publishes the same event
 * minutes later would never validate it. The sweep re-runs
 * {@link crossValidateAgainstFeeds} for every live, not yet routing-eligible
 * crowd report on a schedule, bounded per cycle so a burst of reports cannot
 * starve the service.
 */

import type { Registry } from "@openconditions/model";
import type postgres from "postgres";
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
