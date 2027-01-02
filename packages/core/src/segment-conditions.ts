import type { Attribution, Effect, RoutingRights, Validity } from "@openconditions/model";
import type { LineString } from "geojson";
import { selectionSettled, standingClauses, validityClauses } from "./live-rows.js";
import type { QueryRunner } from "./query-runner.js";

/** Effect kinds that constrain where or how a vehicle may drive. */
export const ROUTING_EFFECT_KINDS = [
  "closure",
  "lane_restriction",
  "speed_limit",
  "access",
  "dimension_limit",
  "hazmat",
] as const;

/**
 * One effect of a live road situation, bound to the segment spine, as the
 * routing read returns it: the situation's classification, the validity the
 * effect falls back to, the effect, the binding of the location the effect
 * applies to (its own, or the situation's) with its ordered spans, and the
 * source's freshness. The ingest
 * service fills the catalogue fields (rights, licence URL, parent source)
 * before projecting it.
 *
 * A span's `geometry` is the occupied part of the directed segment in travel
 * direction, `null` when a spine rebuild dropped the segment since binding.
 */
export interface SegmentConditionRow {
  record_id: string;
  effect_id: string;
  source_id: string;
  kind: string;
  type: string;
  subtype: string | null;
  severity: string;
  /**
   * The validity the effect defaults to when it has no window of its own: its
   * roadworks phase's for a phase effect, else the situation's.
   */
  validity: Validity;
  effect: Effect;
  origin: string;
  evidence_state: string | null;
  routing_eligible: boolean | null;
  record_revision: number;
  expires_at: string | Date | null;
  provenance_attribution: Attribution;
  source_uri: string | null;
  source_checked_at: string | Date | null;
  fresh_until: string | Date | null;
  binding_status: string;
  binding_confidence: number | null;
  binding_resolver_version: string;
  binding_direction_mode: string;
  binding_revision: number;
  graph_generation: string;
  segments: Array<{
    segmentId: string;
    wayId: number;
    dir: "f" | "b";
    startFraction: number;
    endFraction: number;
    geometry: LineString | null;
  }>;
  /** Filled from the feed catalogue: the policy source a catalogue child licenses under. */
  routing_source_id?: string;
  child_source_id?: string | null;
  license_url?: string | null;
  attribution?: string | null;
  rights?: RoutingRights | null;
}

/**
 * Half-width, in metres, of the geometry read for a point-located binding. A
 * point binds to a span with `start_fraction = end_fraction`, and
 * `ST_LineSubstring` on a zero-length range returns a GeoJSON `Point`, which
 * would break the `LineString | null` contract. Widening the cut by 10 m
 * either side keeps the consumer's map-matching input a line while the
 * fractions stay equal and truthful about where the effect is.
 */
export const POINT_SPAN_HALF_M = 10;

export interface SegmentConditionQuery {
  /** Effects whose validity ended before this instant are not read. */
  at: Date;
  bbox?: [number, number, number, number];
  /** Only bindings computed by this resolver version count. */
  resolverVersion: string;
}

/**
 * The bound, routing-relevant effects of live road situations: every effect
 * of a routing kind, and every effect that is restriction evidence (listed,
 * never routed). Only `exact` and `likely` bindings on the active graph
 * generation are read; an effect with its own location reads its own
 * binding, an effect without one the situation's. An effect that states a
 * direction other than its situation's location reads its own binding too,
 * made for that direction: the situation's may cover a carriageway the
 * effect does not apply to, so it is never read in its place. A closure of
 * a ramp reads its own binding as well, made of the slip roads alone: the
 * situation's runs on into the carriageway the ramp joins, which stays open.
 * An effect whose own location has no geometry (only a description) applies somewhere
 * the situation's binding does not establish, so it is not read at all.
 * What peers sent is bound to no graph here and never routed on, nor are this
 * instance's own situations of a source it reads from a peer. Nor is an effect
 * read whose situation is over at `at` by its own word, whatever window the
 * effect states for itself (`validityClauses`). Its evidence is fresh for no
 * longer than the situation itself is served (`standingClauses`).
 * Ordered by situation, then effect.
 */
export async function readSegmentConditionRows(
  db: QueryRunner,
  q: SegmentConditionQuery,
): Promise<SegmentConditionRow[]> {
  const params: unknown[] = [q.at.toISOString(), q.resolverVersion, [...ROUTING_EFFECT_KINDS]];
  if (q.bbox) params.push(...q.bbox);
  return db.execute<SegmentConditionRow[]>(
    `SELECT e.situation_id AS record_id, e.effect_id, s.source_id, s.kind, s.type, s.subtype,
            s.severity,
            COALESCE((SELECT p -> 'validity'
                        FROM jsonb_array_elements(
                               CASE WHEN jsonb_typeof(s.record #> '{details,phases}') = 'array'
                                    THEN s.record #> '{details,phases}' ELSE '[]'::jsonb END) p
                       WHERE e.phase_id <> '' AND p ->> 'id' = e.phase_id
                       LIMIT 1),
                     s.record -> 'validity') AS validity,
            e.value AS effect, s.origin,
            s.evidence_state, s.routing_eligible, s.revision AS record_revision, s.expires_at,
            s.record #> '{provenance,attribution}' AS provenance_attribution,
            s.record #>> '{provenance,sourceUri}' AS source_uri,
            ss.last_network_success_at AS source_checked_at,
            CASE WHEN ss.freshness_deadline IS NOT NULL
                 THEN LEAST(ss.freshness_deadline, carried.records_until, s.expires_at)
            END AS fresh_until,
            b.status AS binding_status, b.confidence AS binding_confidence,
            b.resolver_version AS binding_resolver_version,
            b.direction_mode AS binding_direction_mode,
            b.record_revision AS binding_revision, b.graph_generation,
            COALESCE(seg.segments, '[]'::jsonb) AS segments
       FROM conditions.situation_effect e
       JOIN conditions.situation s ON s.id = e.situation_id
       JOIN conditions.record_binding b ON b.record_class = 'situation' AND b.record_id = s.id
        AND b.effect_id = CASE WHEN jsonb_typeof(e.value #> '{location,geometry}') = 'object'
                                 OR e.value -> 'location' ? 'fuzziness'
                               THEN e.effect_id
                               WHEN e.value -> 'location' IS NULL AND e.value ? 'direction'
                                 AND e.value -> 'direction'
                                     IS DISTINCT FROM s.record #> '{location,direction}'
                               THEN e.effect_id
                               WHEN e.value -> 'location' IS NULL AND e.kind = 'closure'
                                 AND e.value ->> 'scope' = 'ramp'
                               THEN e.effect_id
                               WHEN e.value -> 'location' IS NULL THEN '' END
       JOIN conditions.road_graph_state graph ON graph.singleton AND graph.status = 'ready'
        AND graph.generation = b.graph_generation
       LEFT JOIN conditions.source_status ss ON ss.source = s.source_id
       LEFT JOIN conditions.source_evidence carried ON carried.source = s.source_id
       LEFT JOIN LATERAL (
         SELECT jsonb_agg(jsonb_build_object('segmentId', r.segment_id,
                  'wayId', r.way_id, 'dir', r.dir,
                  'startFraction', r.start_fraction, 'endFraction', r.end_fraction,
                  'geometry', CASE
                    WHEN rs.geom IS NULL THEN NULL
                    WHEN r.start_fraction = r.end_fraction THEN
                      CASE WHEN rs.length_m > 0
                           THEN ST_AsGeoJSON(ST_LineSubstring(rs.geom,
                                  GREATEST(0, r.start_fraction - (${POINT_SPAN_HALF_M})::double precision / rs.length_m),
                                  LEAST(1, r.start_fraction + (${POINT_SPAN_HALF_M})::double precision / rs.length_m)))::jsonb
                           ELSE NULL END
                    ELSE ST_AsGeoJSON(ST_LineSubstring(rs.geom,
                           LEAST(r.start_fraction, r.end_fraction),
                           GREATEST(r.start_fraction, r.end_fraction)))::jsonb END)
                  ORDER BY r.seq) AS segments
           FROM conditions.record_segment r
           LEFT JOIN conditions.road_segment rs ON rs.segment_id = r.segment_id
          WHERE r.record_class = 'situation' AND r.record_id = b.record_id
            AND r.effect_id = b.effect_id) seg ON true
      WHERE ${standingClauses("situation", "s", "now()").join(" AND ")}
        AND ${validityClauses("situation", "s", "$1").join(" AND ")} AND s.domain = 'roads'
        AND ${selectionSettled("s")}
        AND (e.kind = ANY($3::text[]) OR e.applicability_kind = 'unknown'
             OR e.normalization <> 'complete')
        AND b.status IN ('exact', 'likely') AND b.resolver_version = $2
        AND COALESCE(e.value #>> '{location,fuzziness}',
                     s.record #>> '{location,fuzziness}', 'exact') = 'exact'
        AND (e.valid_to IS NULL OR e.valid_to > $1::timestamptz)
        ${q.bbox ? "AND ST_Intersects(e.geom, ST_MakeEnvelope($4, $5, $6, $7, 4326))" : ""}
      ORDER BY e.situation_id, e.effect_id`,
    params,
  );
}
