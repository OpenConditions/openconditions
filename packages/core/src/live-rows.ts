// What the readers of current rows share. Only `liveClauses` leaves the package:
// the latest-reading clauses and record columns of `listLatestObservations`
// and `latestOfFeatures`, and what makes a situation, feature or offer live to
// the lists, the coverage that counts them and the routing read.
import { FUSED_PUBLIC_SOURCE_ID, FUSED_SOURCE_ID } from "@openconditions/model";
import { ownOriginClause } from "./received.js";
import { derivedExit, type Scope, scopeClauses } from "./record-filters.js";
import { withheldFrom } from "./source-exits.js";

/** Current readers of a source wait until every committed removal has finished. */
export const selectionSettled = (t: string): string =>
  `NOT EXISTS (SELECT 1 FROM conditions.source selection
                WHERE selection.id = ${t}.source_id AND selection.pending_removal IS NOT NULL)`;

/** The end, by each endpoint of a source (`conditions.source_endpoint`), of the rows of each class. */
const CARRIED_UNTIL = {
  situation: "records_until",
  feature: "records_until",
  offer: "offers_until",
  observation: "readings_until",
} as const;

/**
 * Whether the polls of its source still carry the row aliased `t` at `at` (a
 * placeholder of a timestamptz): the limit a receiver of the source is told,
 * and the one the sweep ends records by (`conditions.source_evidence`). An on-demand answer goes by its own
 * deadline, and so does a crowd report, whose source nobody polls. Written as
 * one plain anti-join over the table, which the planner can estimate: a page of one source
 * stops early only if it expects to.
 */
export const carriedClause = (cls: keyof typeof CARRIED_UNTIL, t: string, at: string): string =>
  `NOT EXISTS (SELECT 1 FROM conditions.source_endpoint carried
     WHERE carried.source_id = ${t}.source_id AND ${t}.access_mode = 'bulk'
       AND carried.${CARRIED_UNTIL[cls]} <= ${at}::timestamptz)`;

/**
 * The WHERE clauses of this instance's own situations, features or offers
 * over the class table aliased `t` that stand at `at`: not ended, not past
 * their own deadline, carried by their source's polls, and of a source that is
 * not read from a peer.
 */
export const standingClauses = (
  cls: "situation" | "feature" | "offer",
  t: string,
  at: string,
): string[] => [
  `${t}.tombstoned_at IS NULL`,
  `(${t}.expires_at IS NULL OR ${t}.expires_at > ${at}::timestamptz)`,
  carriedClause(cls, t, at),
  ownOriginClause(t),
];

/**
 * The WHERE clauses of the records aliased `t` that do not say themselves that
 * they are over at `at`: their validity has not ended, and a situation is neither
 * ended nor cancelled. They hold for a received record as for one of this
 * instance's own, since the received relations know only until when a peer's
 * grant carries one.
 */
export const validityClauses = (
  cls: "situation" | "feature" | "offer",
  t: string,
  at: string,
): string[] =>
  cls === "feature"
    ? []
    : [
        `(${t}.valid_to IS NULL OR ${t}.valid_to > ${at}::timestamptz)`,
        ...(cls === "situation" ? [`${t}.validity_status NOT IN ('ended', 'cancelled')`] : []),
      ];

/** The WHERE clauses of this instance's own records of a class that are live at `at`, as their list gives them. */
export const liveClauses = (
  cls: "situation" | "feature" | "offer",
  t: string,
  at: string,
): string[] => [...standingClauses(cls, t, at), ...validityClauses(cls, t, at)];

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
    ...scopeClauses("observation", t, scope),
    `NOT EXISTS (SELECT 1 FROM unnest(${t}.fused_sources || ${t}.fused_location_source) contributor(id)
       JOIN conditions.source scope_source ON scope_source.id = contributor.id
      WHERE scope_source.pending_removal IS NOT NULL OR ${withheldFrom("scope_source", exit)})`,
    scope === "operator"
      ? `${t}.source_id <> '${FUSED_PUBLIC_SOURCE_ID}'`
      : `(NOT ${fused} OR (${t}.fused_public AND EXISTS (SELECT 1 FROM conditions.source location_source
          WHERE location_source.id = ${t}.fused_location_source)))`,
  ];
}

/**
 * The WHERE clauses of the readings over the latest-reading table aliased
 * `t` that are current at `at` (a placeholder of a timestamptz) and that
 * `scope` may see: not past their expiry or the end they state, carried by
 * their source's polls, a fused one by those of any contributor (an on-demand one
 * ends it by its own deadline, which the fusion took over), a crowd
 * reading's evidence neither expired nor negated, and of the fused rows only
 * the one the scope reads. This instance's own readings of a source it reads
 * from a peer are not current, nor is a fusion they went into.
 */
export function currentReadingClauses(t: string, at: string, scope: Scope): string[] {
  return [
    `(${t}.expires_at IS NULL OR ${t}.expires_at > ${at}::timestamptz)`,
    `(${t}.reading ? 'validUntil'
      AND (${t}.reading ->> 'validUntil')::timestamptz <= ${at}::timestamptz) IS NOT TRUE`,
    carriedClause("observation", t, at),
    `(${t}.fused_sources IS NULL OR EXISTS (
       SELECT 1 FROM unnest(${t}.fused_sources) contributor(id)
         LEFT JOIN conditions.source asked ON asked.id = contributor.id AND asked.access_mode = 'on_demand'
        WHERE asked.id IS NOT NULL OR NOT EXISTS (SELECT 1 FROM conditions.source_endpoint carried
          WHERE carried.source_id = contributor.id
            AND carried.readings_until <= ${at}::timestamptz)))`,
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
