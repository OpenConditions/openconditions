import type { SpineSegment } from "@openconditions/road-network";
import { deriving } from "@openconditions/storage";
import type postgres from "postgres";
import type { BeforeBatch } from "../capacity/jobs.js";
import {
  type Candidate,
  matchSite,
  type SensorLocation,
  type SensorMatch,
} from "./sensor-candidates.js";
import { nearbySegments } from "./sensor-match.js";

/**
 * Whether travel times may become routing speeds: only when
 * `TRAVEL_TIME_ROUTING` says `true`. Anything else, a typing error included,
 * leaves the routing feed as it is.
 */
export function travelTimeRoutingFromEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  return env["TRAVEL_TIME_ROUTING"]?.trim().toLowerCase() === "true";
}

/** Where a binding of any other version is matched anew: raise it when a rule below or the matcher changes. */
export const TRAVEL_TIME_RULES_VERSION = 3;

/**
 * A mean over a long route spreads a local queue over every exit on it, and
 * one over a few metres says more about the ends of the line than the road.
 */
export const MAX_TRAVEL_TIME_METRES = 1000;
const MIN_TRAVEL_TIME_METRES = 100;
/** How far the drawn and the matched line may each differ from the length the publisher divides by. */
const LENGTH_TOLERANCE = 0.1;
/** The roads without signals or turns, whose delays a router would otherwise count twice. */
const ROAD_CLASSES = new Set(["motorway", "trunk"]);
const MAX_OFFSET_M = 35;
const BATCH = 64;

interface Route {
  feature_id: string;
  definition_hash: string;
  graph_generation: string;
  route_version: string | null;
  length_m: number | null;
  location_hash: string;
  rejection: string | null;
  geometry: SensorLocation["geometry"] | null;
  segments: SpineSegment[] | null;
}

type Span = Pick<SensorMatch, "segment_id" | "from_fraction" | "to_fraction"> & { shared?: true };

function sameSpan(a: Span, b: Span | undefined) {
  return (
    a.segment_id === b?.segment_id &&
    a.from_fraction === b.from_fraction &&
    a.to_fraction === b.to_fraction
  );
}

/**
 * Near a junction a line can stop a few metres either side of the node.
 * Require one complete candidate to occur verbatim inside every other
 * candidate. Never splice a new path or shorten a disputed fraction.
 */
function sharedPath(paths: Candidate[], lengthM: number, roads: Map<string, SpineSegment>) {
  const shortest = paths.reduce((a, b) => (a.pathLengthM <= b.pathLengthM ? a : b));
  const tolerance = Math.min(10, 0.02 * lengthM);
  for (const path of paths) {
    if (
      Math.abs(path.pathLengthM - lengthM) > lengthM * LENGTH_TOLERANCE ||
      path.pathLengthM - shortest.pathLengthM > tolerance ||
      !path.matches.every((m) => ROAD_CLASSES.has(roads.get(m.segment_id)?.highway ?? ""))
    )
      return undefined;
    const start = path.matches.findIndex((m) => sameSpan(m, shortest.matches[0]));
    if (start < 0 || !shortest.matches.every((m, i) => sameSpan(m, path.matches[start + i])))
      return undefined;
  }
  return shortest;
}

/**
 * The directed path of a route on the graph, or why it has none. The path has
 * to be common to every plausible match when the line may be read either way round,
 * and still be the one when it is read as drawn: the publisher does not say
 * that lines follow the traffic.
 */
function matchRoute(
  geometry: SensorLocation["geometry"],
  lengthM: number,
  segments: SpineSegment[],
): { spans: Span[]; reason: null } | { spans: null; reason: string } {
  const site: SensorLocation = { geometry, roads: [{ carriageway: "main" }] };
  const byId = new Map(segments.map((s) => [s.segmentId, s]));
  const resolveTie = (paths: Candidate[]) => sharedPath(paths, lengthM, byId);
  const either = matchSite(site, segments, MAX_OFFSET_M, resolveTie);
  if (either.reason) return { spans: null, reason: either.reason };
  const spans = either.matches.map(({ segment_id, from_fraction, to_fraction }) => ({
    segment_id,
    from_fraction,
    to_fraction,
    ...(either.sharedPath ? { shared: true as const } : {}),
  }));
  const drawn = matchSite(
    { ...site, direction: { basis: "geometry", value: "positive" } },
    segments,
    MAX_OFFSET_M,
    resolveTie,
  );
  const same =
    drawn.reason === null &&
    drawn.matches.length === spans.length &&
    drawn.sharedPath === either.sharedPath &&
    drawn.matches.every((match, i) => sameSpan(match, spans[i]));
  if (!same) return { spans: null, reason: "direction" };
  for (const span of spans) {
    const segment = byId.get(span.segment_id);
    if (segment === undefined || !ROAD_CLASSES.has(segment.highway))
      return { spans: null, reason: "road_class" };
  }
  // The fractions locate cuts on a line in degrees. On a bend they need
  // not represent the same fraction of the distance driven.
  if (Math.abs(either.pathLengthM - lengthM) > lengthM * LENGTH_TOLERANCE)
    return { spans: null, reason: "matched_length" };
  return { spans, reason: null };
}

export interface BindTravelTimesResult {
  /** Routes decided in this run, matched or not. */
  bound: number;
  matched: number;
  /** Routes left for the next run because the time was up. */
  more: boolean;
}

/**
 * Places every travel-time route that has no decision for its present
 * definition on the present graph. A route is decided once: a new revision, a
 * changed line or length, a graph rebuild and a change of the rules each make
 * it due again, and until then its old spans are not used. Stops after
 * `budgetMs` and keeps what it has, so a first run over a national table does
 * not hold its connection for long.
 */
export async function bindTravelTimeRoutes(
  sql: postgres.Sql,
  now: () => string,
  {
    budgetMs = 60_000,
    clock = Date.now,
    beforeBatch,
  }: { budgetMs?: number; clock?: () => number; beforeBatch?: BeforeBatch } = {},
): Promise<BindTravelTimesResult> {
  const deadline = clock() + budgetMs;
  const bind = async (tx: postgres.TransactionSql) => {
    await beforeBatch?.(tx);
    const boundAt = now();
    await tx`DECLARE travel_time_routes NO SCROLL CURSOR FOR
      WITH due AS (
        SELECT f.id, f.content_hash, f.geom, g.generation,
          f.record #>> '{provenance,recordVersion}' AS route_version,
          md5((f.record->'location')::text) AS location_hash,
          (f.record #>> '{details,length,value}')::double precision AS length_m,
          f.record #>> '{details,startCarriageway}' AS start_carriageway,
          f.record #>> '{details,endCarriageway}' AS end_carriageway
        FROM conditions.feature f
        JOIN conditions.source s ON s.id=f.source_id AND s.domain='roads' AND s.product='traveltimes'
        JOIN conditions.road_graph_state g ON g.singleton AND g.status='ready'
        WHERE f.kind='travel_time_route' AND f.tombstoned_at IS NULL AND NOT EXISTS (
          SELECT FROM conditions.travel_time_binding b
          WHERE b.feature_id=f.id AND b.definition_hash=f.content_hash
            AND b.graph_generation=g.generation AND b.rules_version=${TRAVEL_TIME_RULES_VERSION})
      ), sites AS (
        SELECT due.*, CASE
          WHEN length_m IS NULL THEN 'missing_length'
          WHEN geom IS NULL THEN 'missing_geometry'
          WHEN length_m < ${MIN_TRAVEL_TIME_METRES} THEN 'too_short'
          WHEN length_m > ${MAX_TRAVEL_TIME_METRES} THEN 'too_long'
          WHEN start_carriageway IS DISTINCT FROM 'main' OR end_carriageway IS DISTINCT FROM 'main'
            THEN 'carriageway'
          WHEN abs(ST_Length(geom::geography) - length_m) > length_m * ${LENGTH_TOLERANCE}::float8
            THEN 'length_mismatch' END AS rejection
        FROM due
      )
      SELECT id AS feature_id, content_hash AS definition_hash, generation AS graph_generation,
        route_version, length_m, location_hash, rejection,
        CASE WHEN rejection IS NULL THEN ST_AsGeoJSON(geom,15)::jsonb END AS geometry, nearby.segments
      FROM sites ${nearbySegments(tx, MAX_OFFSET_M)}`;
    let bound = 0;
    let matched = 0;
    let more = false;
    while (true) {
      const routes = await tx<
        Route[]
      >`FETCH FORWARD ${tx.unsafe(String(BATCH))} FROM travel_time_routes`;
      if (routes.length === 0) break;
      const rows = routes.map((route) => {
        const { geometry, segments, rejection, ...decided } = route;
        const { spans, reason } =
          rejection !== null || geometry === null || route.length_m === null
            ? { spans: null, reason: rejection ?? "missing_geometry" }
            : matchRoute(geometry, route.length_m, segments ?? []);
        if (spans) matched++;
        return {
          ...decided,
          rules_version: TRAVEL_TIME_RULES_VERSION,
          reason,
          spans: spans === null ? null : tx.json(spans as unknown as postgres.JSONValue),
          bound_at: boundAt,
        };
      });
      await beforeBatch?.(tx);
      bound += rows.length;
      await tx`INSERT INTO conditions.travel_time_binding ${tx(rows)}
        ON CONFLICT (feature_id) DO UPDATE SET
          definition_hash=EXCLUDED.definition_hash, graph_generation=EXCLUDED.graph_generation,
          rules_version=EXCLUDED.rules_version, route_version=EXCLUDED.route_version,
          length_m=EXCLUDED.length_m, location_hash=EXCLUDED.location_hash, reason=EXCLUDED.reason, spans=EXCLUDED.spans,
          bound_at=EXCLUDED.bound_at`;
      if (clock() >= deadline) {
        more = true;
        break;
      }
    }
    await tx`CLOSE travel_time_routes`;
    return { bound, matched, more };
  };
  return deriving(sql, bind, "isolation level repeatable read");
}
