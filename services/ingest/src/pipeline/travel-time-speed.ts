import { CONTRIBUTOR_RECEIPT_VERSION, type Scope, withheldFrom } from "@openconditions/core";
import type postgres from "postgres";
import { CLOCK_SKEW_SECONDS, READING_LIFETIME_MIN, speedScopeClause } from "./speed-coverage.js";
import { MAX_TRAVEL_TIME_METRES, TRAVEL_TIME_RULES_VERSION } from "./travel-time-match.js";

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
/** At most 1% of the shortest route, checked on both the source and the graph. */
const MAX_ENDPOINT_OVERLAP_M = 1;
/** Do not rank near misses at a junction or routes of similar length. */
const MIN_CONFLICT_M = 5;
const MAX_SHORTER_RATIO = 0.8;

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
 * The first reason why the reading `l` (a row of `observation_latest`) may not
 * be routed on along the binding `b`, or NULL. `now` is an SQL expression. The
 * refresh asks it to derive a speed and the routing feed asks it again about
 * the reading then in effect, so a time that is withdrawn, moved or
 * downgraded between two refreshes takes its speed with it.
 */
function readingRejection(now: string): string {
  const quality = "l.reading->'measurement'";
  const below = (score: string, min: number) =>
    `NOT COALESCE((${quality}->>'${score}')::float8 >= ${min}, false)`;
  return `CASE
    WHEN l.value_num IS NULL OR NOT (l.value_num > 0 AND l.value_num < 'Infinity'::float8)
      OR l.effective_until IS NULL THEN 'no_travel_time'
    WHEN l.reading #>> '{provenance,recordVersion}' IS DISTINCT FROM b.route_version
      OR (${quality} #>> '{routeLength,value}')::float8 IS DISTINCT FROM b.length_m
      OR md5((l.template->'location')::text) <> b.location_hash THEN 'route_definition'
    WHEN ${quality}->>'method' IS DISTINCT FROM 'reconstituted' THEN 'method'
    WHEN l.effective_until > ${now} + make_interval(secs => ${CLOCK_SKEW_SECONDS}) THEN 'future'
    WHEN l.effective_until <= ${now} - make_interval(mins => ${READING_LIFETIME_MIN})
      OR l.expires_at <= ${now} THEN 'stale'
    WHEN 3.6 * b.length_m / l.value_num > ${MAX_KPH} THEN 'implausible_speed'
    WHEN ${below("availabilityPct", MIN_AVAILABILITY_PCT)} THEN 'availability'
    WHEN ${below("coveragePct", MIN_COVERAGE_PCT)} THEN 'coverage'
    WHEN ${below("timelinessPct", MIN_TIMELINESS_PCT)} THEN 'timeliness'
  END`;
}

/**
 * The derived speeds `tt` the routing feed may carry now, as the joins and
 * conditions of a query over them. They have to be of the refresh that
 * completed last (`p`) and of the graph now active, each of the present
 * definition of its route, and the reading now in effect has to qualify still.
 * A newer reading that does leaves the speed standing until the next refresh.
 * Each lookup is by key, for the few thousand rows a refresh derives at most.
 */
const SERVED_TRAVEL_TIMES = `
    JOIN conditions.segment_speed_publication p ON p.singleton AND p.travel_times_ready
    JOIN conditions.road_graph_state g
      ON g.singleton AND g.status='ready' AND g.generation=p.graph_generation
    JOIN conditions.observation_latest l ON l.series_id=tt.series_id
    JOIN conditions.feature f ON f.id=l.feature_id AND f.tombstoned_at IS NULL
      AND f.content_hash=tt.definition_hash
    JOIN conditions.travel_time_binding b ON b.feature_id=f.id
      AND b.definition_hash=tt.definition_hash AND b.graph_generation=g.generation
      AND b.rules_version=${TRAVEL_TIME_RULES_VERSION} AND b.reason IS NULL
    WHERE (SELECT conditions.segment_speeds_current())
      AND tt.expires_at > statement_timestamp() AND NOT conditions.source_is_received(l.source_id)
      AND ${readingRejection("statement_timestamp()")} IS NULL`;

function travelTimeLos(speed: string, freeFlow: string): string {
  return `CASE WHEN ${freeFlow} IS NULL OR ${freeFlow} <= 0 THEN 'unknown'
          WHEN ${speed} / ${freeFlow} >= 0.85 THEN 'free_flow'
          WHEN ${speed} / ${freeFlow} >= 0.5 THEN 'heavy'
          WHEN ${speed} / ${freeFlow} >= 0.15 THEN 'queuing'
          ELSE 'stationary' END`;
}

/**
 * Join only spans which still qualify for this request. A withdrawal or a
 * private reading must break the chain even between two speed refreshes.
 * Keep the original rows in storage so each route is still checked separately.
 *
 * Fractions locate points along a line in degrees. Weight speeds by the actual
 * metres between those points. Divide total distance by total time, keeping
 * a uniform speed exact at congestion thresholds. Never round a gap away.
 */
export function travelTimeRowsSql(scope: Scope, includeSites: boolean): string {
  const chain = `PARTITION BY segment_id, contributing, observed_at, permission_licenses
        ORDER BY from_fraction`;
  return `(WITH eligible AS MATERIALIZED (
      SELECT tt.*, p.published_at, LEAST(p.published_at + interval '15 minutes',tt.expires_at,l.expires_at,l.effective_until + make_interval(mins => ${READING_LIFETIME_MIN})) AS deadline, rs.way_id, rs.dir, rs.length_m,
        CASE WHEN tt.from_fraction > 0 OR tt.to_fraction < 1 THEN
          ST_LineSubstring(rs.geom, tt.from_fraction, tt.to_fraction) END AS path
      FROM conditions.travel_time_speed tt
      JOIN conditions.road_segment rs USING (segment_id) ${SERVED_TRAVEL_TIMES}
        AND ${speedScopeClause(scope, "tt")}
    ), pieces AS (
      SELECT *, ST_Length(path::geography) AS metres,
        lag(to_fraction, 1, 0::float8) OVER (${chain}) AS prior_end
      FROM eligible
    ), speeds AS (
      SELECT *,
        count(*) OVER w > 1 AND max(to_fraction) OVER w = 1
          AND bool_and(from_fraction = prior_end AND metres IS NOT NULL AND metres > 0) OVER w
          AND length_m <= ${MAX_TRAVEL_TIME_METRES} AS complete,
        CASE WHEN min(current_kph) OVER w = max(current_kph) OVER w THEN current_kph
          ELSE sum(metres) OVER w / NULLIF(sum(metres / current_kph) OVER w, 0) END AS kph
        ${includeSites ? ", array_agg(series_id::text) OVER w AS sites, min(deadline) OVER w AS first_deadline" : ""}
      FROM pieces
      WINDOW w AS (${chain} ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING)
    )
    SELECT true, way_id, dir, CASE WHEN complete THEN kph ELSE current_kph END, free_flow_kph,
      CASE WHEN complete THEN ${travelTimeLos("kph", "free_flow_kph")} ELSE los END,
      permission_licenses, from_fraction, CASE WHEN complete THEN 1 ELSE to_fraction END,
      ${includeSites ? "CASE WHEN complete THEN sites ELSE ARRAY[series_id::text] END, published_at, CASE WHEN complete THEN first_deadline ELSE deadline END, contributing[1]," : ""}
      CASE WHEN NOT complete THEN ST_AsGeoJSON(path)::jsonb->'coordinates' END
    FROM speeds WHERE NOT complete OR from_fraction = 0)`;
}

/**
 * Removes what the last refresh derived. On its own, so that a derivation that
 * fails cannot bring it back.
 */
export async function dropTravelTimeSpeeds(sql: postgres.TransactionSql): Promise<void> {
  await sql`DELETE FROM conditions.travel_time_speed`;
  await sql`DELETE FROM conditions.travel_time_coverage`;
}

/**
 * Derives routing speeds from travel times, after {@link dropTravelTimeSpeeds}
 * and in the refresh that has just fused the measured speeds, under the same
 * clock.
 *
 * A route supplies the mean speed over its whole length, on its matched spans
 * only. It gives way to any measured link on the same directed way, not just
 * where the two overlap: a router matches both to its own edges, and one edge
 * can end up with both. A counter measures a point and never reaches the feed.
 *
 * A shared path yields to every competing measurement. Among unique
 * matches keep only a substantially shorter route from the same observation
 * period and receipt, checked against every conflict. For a unique pair of
 * adjoining endpoints from the same feed and minute, slightly different
 * coordinates can project just past each other. Keep the upstream endpoint
 * and shorten the downstream span by the overlap. Never fill a gap.
 */
export async function deriveTravelTimeSpeeds(
  sql: postgres.TransactionSql,
  at: string,
): Promise<number> {
  const [result] = await sql<{ routes: number }[]>`
    WITH clock AS (SELECT ${at}::timestamptz AS at), feeds AS (
      SELECT id, ${sql.unsafe(withheldFrom("source", "derive"))} AS withheld
      FROM conditions.source WHERE domain='roads' AND product='traveltimes'
    ), judged AS MATERIALIZED (
      SELECT f.id AS feature_id, f.source_id, l.series_id, l.contributor_receipt_id,
        l.effective_until AS observed_at, l.expires_at, b.length_m, b.spans, b.definition_hash,
        3.6 * b.length_m / NULLIF(l.value_num,0) AS kph,
        CASE WHEN feeds.withheld THEN 'not_permitted'
          WHEN b.feature_id IS NULL THEN 'not_attempted'
          WHEN b.reason IS NOT NULL THEN b.reason
          ELSE ${sql.unsafe(readingRejection("(SELECT at FROM clock)"))} END AS reason
      FROM conditions.feature f
      JOIN feeds ON feeds.id=f.source_id
      LEFT JOIN conditions.road_graph_state g ON g.singleton AND g.status='ready'
      LEFT JOIN conditions.travel_time_binding b ON b.feature_id=f.id
        AND b.definition_hash=f.content_hash AND b.graph_generation=g.generation
        AND b.rules_version=${TRAVEL_TIME_RULES_VERSION}
      LEFT JOIN conditions.observation_latest l ON l.feature_id=f.id AND l.source_id=f.source_id
        AND l.property='traffic.travel_time' AND l.subject_kind='feature' AND l.component_key IS NULL
      WHERE f.kind='travel_time_route' AND f.tombstoned_at IS NULL
    ), spans AS MATERIALIZED (
      SELECT j.feature_id, j.source_id, j.observed_at, j.contributor_receipt_id, j.length_m, s.*
      FROM judged j CROSS JOIN LATERAL jsonb_to_recordset(j.spans)
        AS s(segment_id text, from_fraction float8, to_fraction float8, shared boolean)
      WHERE j.reason IS NULL
    ), measured AS MATERIALIZED (
      SELECT DISTINCT s.feature_id FROM spans s
      JOIN conditions.segment_speed v USING (segment_id)
      WHERE NOT v.is_estimated AND v.from_fraction < v.to_fraction
    ), unmeasured AS MATERIALIZED (
      SELECT * FROM spans s WHERE NOT EXISTS (SELECT FROM measured m WHERE m.feature_id=s.feature_id)
    ), disputed AS MATERIALIZED (
      -- A recovered binding must not even change the neighbour count
      -- used to trim two unambiguous routes. Remove the entire route.
      SELECT DISTINCT a.feature_id FROM unmeasured a JOIN unmeasured b USING (segment_id)
      WHERE a.shared AND a.feature_id <> b.feature_id
        AND a.from_fraction < b.to_fraction AND b.from_fraction < a.to_fraction
    ), free AS MATERIALIZED (
      SELECT * FROM unmeasured u WHERE NOT EXISTS (SELECT FROM disputed d WHERE d.feature_id=u.feature_id)
    ), intersections AS MATERIALIZED (
      -- Count peers separately at each end. A route may meet a neighbour
      -- at each end, but two candidates at the same end are ambiguous.
      SELECT a.feature_id AS upstream, b.feature_id AS downstream, a.segment_id,
        a.to_fraction AS boundary, a.length_m AS upstream_length, b.length_m AS downstream_length,
        a.source_id = b.source_id AND a.observed_at = b.observed_at
        AND a.contributor_receipt_id = b.contributor_receipt_id AS comparable,
        sum(ST_Length(ST_LineSubstring(rs.geom,b.from_fraction,LEAST(a.to_fraction,b.to_fraction))::geography))
          OVER (PARTITION BY LEAST(a.feature_id,b.feature_id),GREATEST(a.feature_id,b.feature_id)) AS overlap_m,
        count(*) OVER (PARTITION BY a.segment_id, a.feature_id) = 1
        AND count(*) OVER (PARTITION BY b.segment_id, b.feature_id) = 1
        AND a.from_fraction < b.from_fraction AND a.to_fraction < b.to_fraction
        AND ST_DWithin(ST_EndPoint(f.geom)::geography, ST_StartPoint(g.geom)::geography,
              ${MAX_ENDPOINT_OVERLAP_M})
        AND ST_Length(ST_LineSubstring(rs.geom, b.from_fraction, a.to_fraction)::geography)
              <= ${MAX_ENDPOINT_OVERLAP_M} AS adjacent
      FROM free a JOIN free b USING (segment_id)
      JOIN conditions.road_segment rs USING (segment_id)
      JOIN conditions.feature f ON f.id=a.feature_id
      JOIN conditions.feature g ON g.id=b.feature_id
      WHERE (a.from_fraction, a.feature_id) < (b.from_fraction, b.feature_id)
        AND b.from_fraction < a.to_fraction
    ), overlapping AS (
      SELECT feature_id FROM disputed
      UNION
      SELECT candidate.feature_id FROM intersections i CROSS JOIN LATERAL
        (VALUES (upstream,upstream_length,downstream_length),
                (downstream,downstream_length,upstream_length)) candidate(feature_id,length_m,peer_length)
      WHERE (i.comparable AND (i.adjacent OR
        (i.overlap_m > ${MIN_CONFLICT_M} AND candidate.length_m <= candidate.peer_length * ${MAX_SHORTER_RATIO}::float8)
      )) IS NOT TRUE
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
        (segment_id, from_fraction, to_fraction, series_id, definition_hash, current_kph,
         free_flow_kph, los, contributing, permission_licenses, observed_at, expires_at)
      SELECT s.segment_id, COALESCE(i.boundary, s.from_fraction), s.to_fraction,
        d.series_id, d.definition_hash, d.kph,
        rs.free_flow_kph,
        ${sql.unsafe(travelTimeLos("d.kph", "rs.free_flow_kph"))},
        d.contributing, d.permission_licenses, d.observed_at,
        LEAST(d.expires_at, d.observed_at + make_interval(mins => ${READING_LIFETIME_MIN}))
      FROM decided d JOIN spans s USING (feature_id)
      JOIN conditions.road_segment rs USING (segment_id)
      LEFT JOIN intersections i ON i.comparable AND i.adjacent AND i.segment_id=s.segment_id AND i.downstream=s.feature_id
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
