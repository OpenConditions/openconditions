import type { Scope } from "@openconditions/core";
import type postgres from "postgres";

/**
 * The SQL condition, over a table with a `contributing` source-id array
 * (`segment_speed` aliased `sp`, or whichever `alias` names), under which
 * `scope` may read a derived value: the operator any, the public none a
 * restricted source contributed to, and all captured measurement licences are public.
 */
export function speedScopeClause(scope: Scope, alias = "sp"): string {
  return scope === "operator"
    ? "true"
    : `conditions.flow_public_licenses(${alias}.permission_licenses)
       AND NOT EXISTS (SELECT 1 FROM conditions.source scope_source
                    WHERE scope_source.id = ANY(${alias}.contributing) AND scope_source.restricted)`;
}

type Sql = postgres.Sql | postgres.TransactionSql;
export const READING_LIFETIME_MIN = 15;

// effective_until can also be a validity deadline for an instantaneous
// reading. Only the end of a measurement period dates a mean speed.
export function speedTime(sql: Sql) {
  return sql`CASE WHEN l.reading->'phenomenonTime' ? 'end' THEN l.effective_until ELSE l.effective_from END`;
}

/** Shared by the rollup and the diagnostic denominator, including unmatched sites. */
export function usableSpeed(sql: Sql, now: string) {
  return sql`l.property='traffic.speed' AND l.component_key IS NULL
    AND l.value_num >= 0 AND l.value_num < 'Infinity'::float8
    AND (l.expires_at IS NULL OR l.expires_at > ${now}::timestamptz)
    AND (NOT (l.reading ? 'validUntil') OR (l.reading->>'validUntil')::timestamptz > ${now}::timestamptz)
    AND ${speedTime(sql)} > ${now}::timestamptz - make_interval(mins => ${READING_LIFETIME_MIN})
    AND ${speedTime(sql)} <= ${now}::timestamptz`;
}

export interface SpeedCoverage {
  asOf: string;
  sites: number;
  withSpeed: number;
  fresh: number;
  matched: number;
  unmatched: Record<string, number>;
  selected: number;
  published: number;
  routing: number;
  publicRouting: number;
}

/**
 * The refresh transaction sees one poll snapshot. A station may have lanes,
 * several qualifiers, multiple matched ways and split winning intervals.
 * Reduce both sides to one row per station before counting. Never infer speed
 * contributors from segment-wide permissions or display attribution.
 */
export async function snapshotSpeedCoverage(sql: postgres.TransactionSql, now: string) {
  await sql`DELETE FROM conditions.speed_coverage`;
  await sql`
    WITH feeds AS (
      SELECT id FROM conditions.source WHERE domain='roads' AND product='flow'
    ), locations AS (
      SELECT DISTINCT ss.subject_key, ss.location_hash FROM conditions.sensor_segment ss
      JOIN conditions.road_segment rs USING (segment_id)
    ), readings AS (
      SELECT l.source_id, l.feature_id, l.series_id,
        l.property='traffic.speed' AND l.component_key IS NULL AS speed,
        ${usableSpeed(sql, now)} AS fresh,
        l.subject_key, md5((l.template->'location')::text) AS location_hash
      FROM conditions.observation_latest l
      JOIN feeds ON feeds.id=l.source_id
      LEFT JOIN conditions.feature f ON f.id=l.feature_id
      WHERE l.subject_kind='feature' AND f.tombstoned_at IS NULL
    ), measured AS (
      SELECT r.source_id, r.feature_id, bool_or(r.speed) AS speed, bool_or(r.fresh) AS fresh,
        min(r.series_id) FILTER (WHERE r.fresh AND m.location_hash=r.location_hash) AS matched_id,
        min(CASE
          WHEN m.subject_key IS NOT NULL OR (failure.location_hash IS NOT NULL AND failure.location_hash IS DISTINCT FROM r.location_hash)
            THEN 'location_changed'
          ELSE coalesce(failure.reason,'not_attempted') END) FILTER (WHERE r.fresh) AS reason
      FROM readings r
      LEFT JOIN locations m ON r.fresh AND m.subject_key=r.subject_key
      LEFT JOIN conditions.sensor_match_failure failure ON r.fresh AND failure.subject_key=r.subject_key
      GROUP BY r.source_id,r.feature_id
    ), inventory AS (
      SELECT source_id, feature_id FROM measured
      UNION
      SELECT f.source_id, f.id FROM conditions.feature f JOIN feeds ON feeds.id=f.source_id
      WHERE f.kind='measurement_site' AND f.tombstoned_at IS NULL
    ), winners AS (
      SELECT site, bool_or(visible) AS published, bool_or(link) AS routing,
        bool_or(visible AND link) AS public_routing
      FROM (
        SELECT unnest(sp.speed_sites) AS site, sp.from_fraction < sp.to_fraction AS link,
          (${sql.unsafe(speedScopeClause("public"))}) AS visible
        FROM conditions.segment_speed sp JOIN conditions.road_segment rs USING (segment_id)
        WHERE NOT sp.is_estimated AND sp.current_kph IS NOT NULL
      ) rows GROUP BY site
    ), losses AS (
      SELECT source_id, reason, count(*) AS n FROM measured
      WHERE fresh AND matched_id IS NULL GROUP BY source_id,reason
    )
    INSERT INTO conditions.speed_coverage(source,as_of,counts)
    SELECT feeds.id,${now},jsonb_build_object(
      'sites',count(i.feature_id),
      'withSpeed',count(*) FILTER (WHERE m.speed),
      'fresh',count(*) FILTER (WHERE m.fresh),
      'matched',count(m.matched_id),
      'unmatched',coalesce((SELECT jsonb_object_agg(reason,n) FROM losses WHERE source_id=feeds.id),'{}'::jsonb),
      'selected',count(w.site),
      'published',count(*) FILTER (WHERE w.published),
      'routing',count(*) FILTER (WHERE w.routing),
      'publicRouting',count(*) FILTER (WHERE w.public_routing))
    FROM feeds LEFT JOIN inventory i ON i.source_id=feeds.id
    LEFT JOIN measured m USING (source_id,feature_id)
    LEFT JOIN winners w ON w.site=m.matched_id
    GROUP BY feeds.id`;
}

export async function readSpeedCoverage(sql: postgres.Sql): Promise<Map<string, SpeedCoverage>> {
  const rows = await sql<{ source: string; as_of: Date; counts: Omit<SpeedCoverage, "asOf"> }[]>`
    SELECT source,as_of,counts FROM conditions.speed_coverage`;
  return new Map(rows.map((row) => [row.source, { ...row.counts, asOf: row.as_of.toISOString() }]));
}
