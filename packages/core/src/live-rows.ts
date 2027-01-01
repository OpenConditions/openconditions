// What the readers of current rows share, kept out of the package barrel:
// the latest-reading clauses and record columns of `listLatestObservations`
// and `latestOfFeatures`, and the live-offer clauses of `listOffers` and
// `offersOfFeatures`.
import { FUSED_PUBLIC_SOURCE_ID, FUSED_SOURCE_ID } from "@openconditions/model";
import { ownOriginClause } from "./received.js";
import { derivedExit, type Scope, scopeClauses } from "./record-filters.js";
import { withheldFrom } from "./source-exits.js";

/** The source id of every crowd row. */
export const CROWD_SOURCE_ID = "crowd";

/**
 * The WHERE clauses `scope` adds over the latest-reading table aliased `t`,
 * which choose the fused reading a scope reads (at most one per subject,
 * property and qualifiers). The operator reads the `@fused` row, the fusion
 * of every contributor. The public reads the fused row flagged
 * `fused_public`: an `@fused` row all of whose contributors are public, or
 * else the `@fused-public` row beside it. Either scope leaves out the
 * readings of a source withheld from it, and a fused reading to which a source
 * contributed (`fused_sources`) or lent its place (`fused_location_source`)
 * that may not be worked into what the scope reads, which covers a denial since
 * the row was fused. The public row also needs the place's source to be one
 * the catalogue holds: until then nothing says it may be passed on.
 */
function latestScopeClauses(t: string, scope: Scope): string[] {
  const exit = derivedExit(scope);
  const fused = `${t}.source_id IN ('${FUSED_SOURCE_ID}', '${FUSED_PUBLIC_SOURCE_ID}')`;
  return [
    ...scopeClauses(t, scope),
    `NOT EXISTS (SELECT 1 FROM unnest(${t}.fused_sources || ${t}.fused_location_source) contributor(id)
       JOIN conditions.source scope_source ON scope_source.id = contributor.id
      WHERE ${withheldFrom("scope_source", exit)})`,
    scope === "operator"
      ? `${t}.source_id <> '${FUSED_PUBLIC_SOURCE_ID}'`
      : `(NOT ${fused} OR (${t}.fused_public AND EXISTS (SELECT 1 FROM conditions.source location_source
          WHERE location_source.id = ${t}.fused_location_source)))`,
  ];
}

/**
 * The WHERE clauses of the readings over the latest-reading table aliased
 * `t` that are current at `at` (a placeholder of a timestamptz) and that
 * `scope` may see: not past their expiry, a crowd reading's evidence neither
 * expired nor negated, and of the fused rows only the one the scope reads.
 * This instance's own readings of a source it reads from a peer are not
 * current, nor is a fusion they went into.
 */
export function currentReadingClauses(t: string, at: string, scope: Scope): string[] {
  return [
    `(${t}.expires_at IS NULL OR ${t}.expires_at > ${at}::timestamptz)`,
    `(${t}.evidence_state IS NULL OR ${t}.evidence_state NOT IN ('expired', 'negated'))`,
    ownOriginClause(t),
    `NOT EXISTS (SELECT 1 FROM unnest(${t}.fused_sources) contributor(id)
      WHERE conditions.source_is_received(contributor.id))`,
    ...latestScopeClauses(t, scope),
  ];
}

/**
 * The select list of a latest-reading row of the table aliased `t` as its
 * stored record (`record`) with the evidence summary `withEvidence` merges.
 */
export function readingColumns(t: string): string {
  return `conditions.observation_record(${t}.template, ${t}.reading) AS record,
            ${t}.evidence_state, ${t}.confidence_score,
            false AS routing_eligible, ${t}.corroborations`;
}

/**
 * The WHERE clauses of the offers of the table aliased `t` live at `at` (a
 * placeholder of a timestamptz): not tombstoned, not past their expiry,
 * their validity not ended.
 */
export function liveOfferClauses(t: string, at: string): string[] {
  return [
    `${t}.tombstoned_at IS NULL`,
    `(${t}.expires_at IS NULL OR ${t}.expires_at > ${at}::timestamptz)`,
    `(${t}.valid_to IS NULL OR ${t}.valid_to > ${at}::timestamptz)`,
    ownOriginClause(t),
  ];
}
