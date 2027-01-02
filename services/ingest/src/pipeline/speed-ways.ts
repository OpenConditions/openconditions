import { CONTRIBUTOR_RECEIPT_VERSION, type Scope } from "@openconditions/core";
import { speedScopeClause } from "./speed-coverage.js";
import { TRAVEL_TIME_RULES_VERSION } from "./travel-time-match.js";

/** A complete inventory or an explicit refusal. Never silently truncate a graph. */
export const MAX_SPEED_WAYS = 250_000;

/**
 * Prepare the router for quiet links too. The identity of a matched line and
 * its permission evidence matter here, not the value or age of its last
 * sample. Only the live speed query can authorise a speed on one of these IDs.
 */
export function speedWaysSql(scope: Scope, travelTimes: boolean): string {
  const routes = travelTimes
    ? `
    UNION ALL
    SELECT span.segment_id, f.source_id, l.contributor_receipt_id
    FROM conditions.travel_time_binding b
    JOIN graph g ON g.generation=b.graph_generation
    JOIN conditions.feature f ON f.id=b.feature_id AND f.content_hash=b.definition_hash
      AND f.kind='travel_time_route' AND f.tombstoned_at IS NULL
    JOIN conditions.source src ON src.id=f.source_id AND src.domain='roads' AND src.product='traveltimes'
      AND NOT conditions.source_is_received(src.id)
    JOIN conditions.observation_latest l ON l.feature_id=f.id AND l.source_id=f.source_id
      AND l.property='traffic.travel_time' AND l.subject_kind='feature' AND l.component_key IS NULL
      AND md5((l.template->'location')::text)=b.location_hash
      AND l.reading #>> '{provenance,recordVersion}' IS NOT DISTINCT FROM b.route_version
    CROSS JOIN LATERAL jsonb_to_recordset(b.spans) AS span(segment_id text)
    WHERE b.reason IS NULL AND b.rules_version=${TRAVEL_TIME_RULES_VERSION}`
    : "";
  return `WITH graph AS (
      SELECT generation FROM conditions.road_graph_state WHERE singleton AND status='ready'
    ), links AS MATERIALIZED (
      SELECT ss.segment_id, l.source_id, l.contributor_receipt_id
      FROM conditions.sensor_segment ss
      JOIN conditions.observation_latest l ON l.subject_key=ss.subject_key
        AND l.subject_kind='feature' AND l.property='traffic.speed' AND l.component_key IS NULL
        AND md5((l.template->'location')::text)=ss.location_hash
      JOIN conditions.source src ON src.id=l.source_id AND src.domain='roads' AND src.product='flow'
        AND NOT conditions.source_is_received(src.id)
      LEFT JOIN conditions.feature f ON f.id=l.feature_id
      WHERE ss.from_fraction < ss.to_fraction AND f.tombstoned_at IS NULL AND EXISTS (SELECT FROM graph)
      ${routes}
    ), permissions AS MATERIALIZED (
      SELECT source_id, contributor_receipt_id, ARRAY[source_id] AS contributing,
        conditions.flow_receipt_permissions(ARRAY[contributor_receipt_id], contributor_receipt_id IS NOT NULL,
          ${CONTRIBUTOR_RECEIPT_VERSION}) AS permission_licenses
      FROM (SELECT DISTINCT source_id, contributor_receipt_id FROM links) inputs
    )
    SELECT rs.way_id AS "wayId", conditions.flow_permission_union(jsonb_agg(DISTINCT p.permission_licenses)) AS "permissionLicenses"
    FROM links l JOIN conditions.road_segment rs USING (segment_id)
    JOIN permissions p ON p.source_id=l.source_id AND p.contributor_receipt_id=l.contributor_receipt_id
    WHERE ${speedScopeClause(scope, "p")}
    GROUP BY rs.way_id ORDER BY rs.way_id LIMIT ${MAX_SPEED_WAYS + 1}`;
}
