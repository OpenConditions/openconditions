import { updateReliability } from "@openconditions/core";
import type { EvidenceState, Registry } from "@openconditions/model";
import { SourcePublication, updateRows } from "@openconditions/storage";
import type postgres from "postgres";
import { publishCrowd } from "../crowd.js";
import { recomputeEvidence, recomputeObservationEvidence } from "../evidence/recompute.js";

type Sql = postgres.Sql;

/** An external resolution of a crowd report's truth. */
export interface ExternalResolution {
  source: "official" | "reviewer" | "objective";
  /** `withdrawn` takes an official confirmation back: what it matched stands no longer. */
  outcome: "confirmed" | "rejected" | "withdrawn";
  /**
   * The record that justified this resolution — for an `official`
   * cross-validation, the agreeing FEED situation. External resolution is the
   * ONLY path to routing eligibility, so which record said so must be
   * auditable: it is recorded as `report_evidence.source_id` (the feed) plus
   * `details.matchedRecord` (the exact record). A reviewer or objective
   * resolution has none.
   */
  matchedRecord?: { class: string; id: string; sourceId: string };
}

export interface ResolutionResult {
  evidenceState: EvidenceState;
  routingEligible: boolean;
}

/**
 * Map a resolution onto the `report_evidence.evidence_kind` CHECK set. The
 * kind carries the ledger semantics (confirmation vs rejection); the TRUE
 * source always travels in `details.source`, so an official/objective
 * rejection stored as `reviewer_reject` stays fully reconstructable.
 */
function evidenceKindFor(
  resolution: ExternalResolution,
): "official_match" | "reviewer_accept" | "reviewer_reject" {
  if (resolution.outcome === "rejected") return "reviewer_reject";
  return resolution.source === "reviewer" ? "reviewer_accept" : "official_match";
}

/**
 * Apply an EXTERNAL resolution (official feed match, reviewer decision, or
 * objective outcome) to a crowd situation or crowd observation (`target`: a
 * situation id, or the record it names) — the ONE place reporter
 * reputation is trained. Everything runs in a single transaction under the
 * crowd lock, holding FOR UPDATE on the situation:
 *
 * 1. Append the external `report_evidence` row, unless the last one of the same
 *    source says the same, so a double resolution is a no-op.
 * 2. Recompute the situation's evidence in-tx: a confirmation makes it
 *    `externally_resolved` (the only routing-eligible state); a rejection
 *    negates.
 * 3. Update Beta posteriors via core's `updateReliability` for the
 *    ORIGINATING reporter (the key on the first `report` row) and every
 *    DISTINCT confirming key whose confirm came STRICTLY BEFORE the report
 *    was first settled (the earliest external row, or `now` on the first
 *    resolution). A confirm that postdates the first resolution earned no
 *    honest signal and is never trained. Confirmed → +α, rejected → +β.
 *    Pre-cutoff confirmers also get `corroborated_count + 1` on a confirmed
 *    resolution. A withdrawal trains nobody, and neither does the official
 *    match that follows one: it is the same event, already learned from.
 *
 * BINDING: only these externally RESOLVED outcomes touch any posterior.
 * Crowd corroboration alone changes evidence state but never reputation, so
 * colluding keys cannot train one another.
 *
 * Pass the crowd's publication to COMPOSE the resolution inside a larger
 * transaction (e.g. a reviewer reject that resolves then tombstones); with a
 * pool it runs in one of its own.
 *
 * Returns null for a missing record, an official match on a disputed or ended
 * situation and a withdrawal on an ended one.
 */
export async function applyExternalResolution(
  db: Sql | SourcePublication,
  registry: Registry,
  target: string | CrowdRecordRef,
  resolution: ExternalResolution,
  now: string,
): Promise<ResolutionResult | null> {
  const ref: CrowdRecordRef =
    typeof target === "string" ? { class: "situation", id: target } : target;
  if (db instanceof SourcePublication) return resolveWithin(db, registry, ref, resolution, now);
  return db.begin(async (tx) =>
    resolveWithin(await publishCrowd(tx), registry, ref, resolution, now),
  );
}

/** A crowd record evidence is kept for: a situation, or an observation by its record id. */
export interface CrowdRecordRef {
  class: "situation" | "observation";
  id: string;
}

async function resolveWithin(
  publication: SourcePublication,
  registry: Registry,
  ref: CrowdRecordRef,
  resolution: ExternalResolution,
  now: string,
): Promise<ResolutionResult | null> {
  const { tx } = publication;
  const situationId = ref.id;
  const recordClass = ref.class;
  const [situation] =
    recordClass === "situation"
      ? await tx<{ evidence_state: EvidenceState; routing_eligible: boolean }[]>`
          SELECT evidence_state, routing_eligible FROM conditions.situation
          WHERE id = ${situationId}
            AND (${resolution.source !== "official"} OR (tombstoned_at IS NULL
                 AND (${resolution.outcome === "withdrawn"} OR flagged_at IS NULL)))
          FOR UPDATE
        `
      : await tx<{ evidence_state: EvidenceState; routing_eligible: boolean }[]>`
          SELECT evidence_state, false AS routing_eligible FROM conditions.observation_latest
          WHERE crowd_record_id = ${situationId} FOR UPDATE
        `;
  if (situation === undefined) return null;

  const kind = evidenceKindFor(resolution);
  const matched = resolution.matchedRecord;
  const details = {
    source: resolution.source,
    outcome: resolution.outcome,
    ...(matched === undefined ? {} : { matchedRecord: { class: matched.class, id: matched.id } }),
  };

  const [prior] = await tx<
    { first_external: Date | null; said: string | null; learned: boolean | null }[]
  >`
    SELECT MIN(occurred_at) AS first_external,
           (array_agg(details->>'outcome' ORDER BY occurred_at DESC, id DESC)
             FILTER (WHERE details->>'source' = ${resolution.source}))[1] AS said,
           bool_or(details->>'source' = ${resolution.source}
             AND details->>'outcome' = ${resolution.outcome}) AS learned
      FROM conditions.report_evidence
     WHERE record_class = ${recordClass} AND record_id = ${situationId}
       AND evidence_kind IN ('official_match', 'reviewer_accept', 'reviewer_reject')
  `;
  const cutoffIso =
    prior?.first_external == null ? now : new Date(prior.first_external).toISOString();

  if (prior?.said === resolution.outcome) {
    return {
      evidenceState: situation.evidence_state,
      routingEligible: situation.routing_eligible,
    };
  }
  await tx`
    INSERT INTO conditions.report_evidence
      (record_class, record_id, evidence_kind, actor_key_id, source_id, occurred_at, details)
    VALUES (${recordClass}, ${situationId}, ${kind}, NULL, ${matched?.sourceId ?? null}, ${now},
            ${tx.json(details)})
  `;

  const result =
    recordClass === "situation"
      ? await recomputeEvidence(publication, registry, situationId, now)
      : await recomputeObservationEvidence(publication, registry, situationId, now);
  const resolved: ResolutionResult = {
    evidenceState: result?.state ?? situation.evidence_state,
    routingEligible: result?.routingEligible ?? situation.routing_eligible,
  };
  const { outcome } = resolution;
  if (outcome === "withdrawn" || prior?.learned) return resolved;

  const [originator] = await tx<{ actor_key_id: string | null }[]>`
    SELECT actor_key_id FROM conditions.report_evidence
    WHERE record_class = ${recordClass} AND record_id = ${situationId} AND evidence_kind = 'report'
    ORDER BY occurred_at, id
    LIMIT 1
  `;
  const originatingKey = originator?.actor_key_id ?? null;

  const confirmerRows = await tx<{ actor_key_id: string }[]>`
    SELECT DISTINCT actor_key_id FROM conditions.report_evidence
    WHERE record_class = ${recordClass} AND record_id = ${situationId}
      AND evidence_kind = 'confirm'
      AND actor_key_id IS NOT NULL
      AND occurred_at < ${cutoffIso}::timestamptz
  `;
  const confirmerKeys = confirmerRows
    .map((row) => row.actor_key_id)
    .filter((key) => key !== originatingKey);

  const affectedKeys = [...new Set([originatingKey, ...confirmerKeys])]
    .filter((key): key is string => key !== null)
    .sort();
  if (affectedKeys.length > 0) {
    const reporters = await tx<
      { key_id: string; reputation_alpha: number; reputation_beta: number }[]
    >`
      SELECT key_id, reputation_alpha, reputation_beta FROM conditions.reporter
      WHERE key_id = ANY(${affectedKeys})
      ORDER BY key_id
      FOR UPDATE
    `;
    // The ordered read locks every reporter before the first batch is written.
    const updates = reporters.map((reporter) => {
      const posterior = updateReliability(
        { alpha: reporter.reputation_alpha, beta: reporter.reputation_beta },
        outcome,
      );
      return {
        key_id: reporter.key_id,
        reputation_alpha: posterior.alpha,
        reputation_beta: posterior.beta,
      };
    });
    // A lone reporter already takes one statement. Avoid the JSON round trip.
    const single = updates.length === 1 ? updates[0] : undefined;
    if (single !== undefined) {
      await tx`
        UPDATE conditions.reporter
        SET reputation_alpha = ${single.reputation_alpha}, reputation_beta = ${single.reputation_beta}
        WHERE key_id = ${single.key_id}
      `;
    } else {
      await updateRows(
        tx,
        "reporter",
        { name: "key_id", type: "text" },
        [
          { name: "reputation_alpha", type: "double precision" },
          { name: "reputation_beta", type: "double precision" },
        ],
        updates,
      );
    }
  }
  if (outcome === "confirmed" && confirmerKeys.length > 0) {
    await tx`
      UPDATE conditions.reporter
      SET corroborated_count = corroborated_count + 1
      WHERE key_id = ANY(${confirmerKeys})
    `;
  }

  return resolved;
}
