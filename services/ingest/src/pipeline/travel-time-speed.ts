import { CONTRIBUTOR_RECEIPT_VERSION } from "@openconditions/core";
import type postgres from "postgres";
import { CLOCK_SKEW_SECONDS, READING_LIFETIME_MIN, speedScopeClause } from "./speed-coverage.js";
import { TRAVEL_TIME_RULES_VERSION } from "./travel-time-match.js";

/**
 * What the publisher has to say about a time before a route is routed on it.
 * Of the three scores timeliness is the telling one: NDW may use observations
 * up to 30 minutes old, and 90 stands for well under ten minutes on average.
 */
const MIN_AVAILABILITY_PCT = 90;
const MIN_COVERAGE_PCT = 50;
const MIN_TIMELINESS_PCT = 90;
/** The publisher caps its speeds at 120% of the limit; a mean above this is a wrong length or time. */
const MAX_KPH = 160;

export interface TravelTimeCoverage {
  asOf: string;
  /** Live routes of the feed: those supplying a routing speed and those withheld. */
  routes: number;
  routing: number;
  /** Routes the public routing feed carries. */
  publicRouting: number;
  /** Every other route, once, under the first reason that rules it out. */
  withheld: Record<string, number>;
}

/**
 * Replaces the routing speeds derived from travel times, and with `enabled`
 * false only removes them. Runs in the refresh that has just fused the
 * measured speeds, under the same clock.
 *
 * A route supplies the mean speed over its whole length, on its matched spans
 * only. It gives way to any measured link on the same directed way, not just
 * where the two overlap: a router matches both to its own edges, and one edge
 * can end up with both. Two routes over the same stretch are both withheld,
 * as nothing says which is right. A counter is no reason to withhold a route:
 * it measures a point, and the routing feed carries none.
 */
export async function deriveTravelTimeSpeeds(
  sql: postgres.TransactionSql,
  at: string,
  enabled: boolean,
): Promise<number> {
  await sql`DELETE FROM conditions.travel_time_speed`;
  await sql`DELETE FROM conditions.travel_time_coverage`;
  if (!enabled) return 0;
  const [result] = await sql<{ routes: number }[]>`
    WITH feeds AS (
      SELECT id FROM conditions.source WHERE domain='roads' AND product='traveltimes'
    ), read AS MATERIALIZED (
      SELECT f.id AS feature_id, f.source_id, l.series_id, l.contributor_receipt_id,
        l.value_num AS seconds, l.effective_until AS observed_at, l.expires_at,
        l.reading->'measurement' AS quality,
        l.reading #>> '{provenance,recordVersion}' AS reading_version,
        b.feature_id IS NOT NULL AS bound, b.reason AS rejection, b.spans, b.length_m,
        b.route_version, b.graph_generation
      FROM conditions.feature f
      JOIN feeds ON feeds.id=f.source_id
      LEFT JOIN conditions.road_graph_state g ON g.singleton AND g.status='ready'
      LEFT JOIN conditions.travel_time_binding b ON b.feature_id=f.id
        AND b.definition_hash=f.content_hash AND b.graph_generation=g.generation
        AND b.rules_version=${TRAVEL_TIME_RULES_VERSION}
      LEFT JOIN conditions.observation_latest l ON l.feature_id=f.id AND l.source_id=f.source_id
        AND l.property='traffic.travel_time' AND l.subject_kind='feature' AND l.component_key IS NULL
      WHERE f.kind='travel_time_route' AND f.tombstoned_at IS NULL
    ), judged AS (
      SELECT read.*, 3.6 * length_m / NULLIF(seconds,0) AS kph, CASE
        WHEN NOT bound THEN 'not_attempted'
        WHEN rejection IS NOT NULL THEN rejection
        WHEN seconds IS NULL OR NOT (seconds > 0 AND seconds < 'Infinity'::float8)
          OR observed_at IS NULL THEN 'no_travel_time'
        WHEN reading_version IS DISTINCT FROM route_version THEN 'route_revision'
        WHEN quality->>'method' IS DISTINCT FROM 'reconstituted' THEN 'method'
        WHEN observed_at > ${at}::timestamptz + make_interval(secs => ${CLOCK_SKEW_SECONDS}) THEN 'future'
        WHEN observed_at <= ${at}::timestamptz - make_interval(mins => ${READING_LIFETIME_MIN})
          OR expires_at <= ${at}::timestamptz THEN 'stale'
        WHEN 3.6 * length_m / seconds > ${MAX_KPH} THEN 'implausible_speed'
        WHEN NOT COALESCE((quality->>'availabilityPct')::float8 >= ${MIN_AVAILABILITY_PCT}, false) THEN 'availability'
        WHEN NOT COALESCE((quality->>'coveragePct')::float8 >= ${MIN_COVERAGE_PCT}, false) THEN 'coverage'
        WHEN NOT COALESCE((quality->>'timelinessPct')::float8 >= ${MIN_TIMELINESS_PCT}, false) THEN 'timeliness'
        END AS reason
      FROM read
    ), spans AS MATERIALIZED (
      SELECT j.feature_id, s.*
      FROM judged j CROSS JOIN LATERAL jsonb_to_recordset(j.spans)
        AS s(segment_id text, from_fraction float8, to_fraction float8)
      WHERE j.reason IS NULL
    ), measured AS MATERIALIZED (
      SELECT DISTINCT s.feature_id FROM spans s
      JOIN conditions.segment_speed v USING (segment_id)
      WHERE NOT v.is_estimated AND v.from_fraction < v.to_fraction
    ), free AS MATERIALIZED (
      SELECT * FROM spans s WHERE NOT EXISTS (SELECT FROM measured m WHERE m.feature_id=s.feature_id)
    ), overlapping AS (
      SELECT DISTINCT a.feature_id FROM free a JOIN free b USING (segment_id)
      WHERE a.feature_id <> b.feature_id
        AND a.from_fraction < b.to_fraction AND b.from_fraction < a.to_fraction
    ), decided AS MATERIALIZED (
      SELECT j.*, CASE
          WHEN j.reason IS NOT NULL THEN j.reason
          WHEN EXISTS (SELECT FROM measured m WHERE m.feature_id=j.feature_id) THEN 'measured_link'
          WHEN EXISTS (SELECT FROM overlapping o WHERE o.feature_id=j.feature_id) THEN 'overlap'
        END AS outcome,
        ARRAY[j.source_id] AS contributing,
        CASE WHEN j.reason IS NULL THEN conditions.flow_receipt_permissions(
          ARRAY[j.contributor_receipt_id], j.contributor_receipt_id IS NOT NULL,
          ${CONTRIBUTOR_RECEIPT_VERSION}) END AS permission_licenses
      FROM judged j
    ), derived AS (
      INSERT INTO conditions.travel_time_speed
        (segment_id, from_fraction, to_fraction, series_id, graph_generation, current_kph,
         free_flow_kph, los, contributing, permission_licenses, observed_at, expires_at, updated_at)
      SELECT s.segment_id, s.from_fraction, s.to_fraction, d.series_id, d.graph_generation, d.kph,
        rs.free_flow_kph,
        CASE WHEN rs.free_flow_kph IS NULL OR rs.free_flow_kph <= 0 THEN 'unknown'
          WHEN d.kph / rs.free_flow_kph >= 0.85 THEN 'free_flow'
          WHEN d.kph / rs.free_flow_kph >= 0.5 THEN 'heavy'
          WHEN d.kph / rs.free_flow_kph >= 0.15 THEN 'queuing'
          ELSE 'stationary' END,
        d.contributing, d.permission_licenses, LEAST(d.observed_at, ${at}::timestamptz),
        LEAST(d.expires_at, d.observed_at + make_interval(mins => ${READING_LIFETIME_MIN})), ${at}
      FROM decided d JOIN spans s USING (feature_id)
      JOIN conditions.road_segment rs USING (segment_id)
      WHERE d.outcome IS NULL
    ), counted AS (
      INSERT INTO conditions.travel_time_coverage (source, as_of, counts)
      SELECT feeds.id, ${at}, jsonb_build_object(
        'routes', count(d.feature_id),
        'routing', count(*) FILTER (WHERE d.feature_id IS NOT NULL AND d.outcome IS NULL),
        'publicRouting', count(*) FILTER (WHERE d.feature_id IS NOT NULL AND d.outcome IS NULL
          AND ${sql.unsafe(speedScopeClause("public", "d"))}),
        'withheld', COALESCE((SELECT jsonb_object_agg(outcome, n) FROM (
          SELECT outcome, count(*) AS n FROM decided w
          WHERE w.source_id=feeds.id AND outcome IS NOT NULL GROUP BY outcome) reasons), '{}'::jsonb))
      FROM feeds LEFT JOIN decided d ON d.source_id=feeds.id
      GROUP BY feeds.id
    )
    SELECT count(*)::int AS routes FROM decided WHERE outcome IS NULL`;
  return result?.routes ?? 0;
}

export async function readTravelTimeCoverage(
  sql: postgres.Sql,
): Promise<Map<string, TravelTimeCoverage>> {
  const rows = await sql<
    { source: string; as_of: Date; counts: Omit<TravelTimeCoverage, "asOf"> }[]
  >`SELECT source, as_of, counts FROM conditions.travel_time_coverage`;
  return new Map(rows.map((row) => [row.source, { ...row.counts, asOf: row.as_of.toISOString() }]));
}
