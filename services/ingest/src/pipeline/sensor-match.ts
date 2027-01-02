import type { SpineSegment } from "@openconditions/road-network";
import { deriving } from "@openconditions/storage";
import type postgres from "postgres";
import type { BeforeBatch } from "../capacity/jobs.js";
import {
  MAX_CANDIDATES,
  matchSite,
  type SensorLocation,
  type SensorMatch,
} from "./sensor-candidates.js";

export interface MatchSensorsOptions {
  /** Maximum separation in metres anywhere along the measured extent. */
  maxOffsetM?: number;
  beforeBatch?: BeforeBatch;
}

export interface MatchSensorsResult {
  /** Number of distinct sites matched, including sites covering several segments. */
  matched: number;
}

interface Site {
  subject_key: string;
  location: SensorLocation;
  location_hash: string | null;
  rejection: "conflicting_location" | "missing_geometry" | "feature_conflict" | null;
  segments: SpineSegment[] | null;
}

/**
 * The `segments` of the directed graph within `radius` metres of each row of
 * `sites` whose `rejection` is null, as a join to add to a query over it.
 * The index box is only a prefilter. One more than the search budget is
 * returned, so the matcher can tell that a neighbourhood exceeds it.
 */
export function nearbySegments(sql: postgres.Sql | postgres.TransactionSql, radius: number) {
  return sql`
    CROSS JOIN LATERAL (
      SELECT jsonb_agg(jsonb_build_object(
        'segmentId', r.segment_id, 'wayId', r.way_id, 'dir', r.dir,
        'coords', ST_AsGeoJSON(r.geom,15)::jsonb->'coordinates', 'lengthM', r.length_m,
        'highway', r.highway, 'ref', r.ref
      )) AS segments
      FROM (
        SELECT rs.* FROM conditions.road_segment rs
        WHERE sites.rejection IS NULL AND rs.geom && ST_Expand(sites.geom,
          ${radius}/(110000.0 * greatest(0.001, cos(radians(greatest(abs(ST_YMax(sites.geom)),abs(ST_YMin(sites.geom))))))),
          ${radius}/110000.0)
          AND ST_DWithin(rs.geom::geography,sites.geom::geography,${radius})
        LIMIT ${MAX_CANDIDATES + 1}
      ) r
    ) nearby`;
}

/**
 * Stream one snapshot of site-level readings and the nearby directed graph.
 * Keep every candidate within the metric gate or decline the site if the
 * neighbourhood exceeds the search budget.
 */
async function stageMatches(
  tx: postgres.TransactionSql,
  radius: number,
  now: string,
  beforeBatch?: BeforeBatch,
): Promise<number> {
  await tx`CREATE TEMP TABLE sensor_matches (LIKE conditions.sensor_segment INCLUDING INDEXES) ON COMMIT DROP`;
  await tx`DELETE FROM conditions.sensor_match_failure`;
  await tx`DECLARE flow_sites NO SCROLL CURSOR FOR
    WITH sites AS (
      SELECT l.subject_key, (array_agg(l.geom))[1] AS geom,
        count(DISTINCT l.template->'location') AS locations, bool_and(l.geom IS NOT NULL) AS located,
        (array_agg(l.template->'location'))[1] AS loc,
        (array_agg(f.record->'location'))[1] AS feature
      FROM conditions.observation_latest l
      JOIN conditions.source s ON s.id=l.source_id AND s.domain='roads' AND s.product='flow'
      LEFT JOIN conditions.feature f ON f.id=l.feature_id
      WHERE l.property IN ('traffic.speed','traffic.los') AND l.subject_kind='feature'
        AND l.component_key IS NULL AND f.tombstoned_at IS NULL
      GROUP BY l.subject_key
    ), checked AS (
      SELECT *, CASE
        WHEN NOT located OR loc IS NULL THEN 'missing_geometry'
        WHEN locations <> 1 THEN 'conflicting_location'
        WHEN feature->'direction' <> loc->'direction' OR feature->'roads' <> loc->'roads'
          THEN 'feature_conflict' END AS rejection
      FROM sites
    )
    SELECT subject_key, rejection, CASE WHEN locations=1 THEN md5(loc::text) END AS location_hash,
      jsonb_strip_nulls(jsonb_build_object(
        'geometry', ST_AsGeoJSON(geom,15)::jsonb,
        'direction', COALESCE(loc->'direction',feature->'direction'),
        'roads', COALESCE(loc->'roads',feature->'roads')
      )) AS location, nearby.segments
    FROM checked sites ${nearbySegments(tx, radius)}`;
  let matched = 0;
  while (true) {
    const sites = await tx<Site[]>`FETCH FORWARD 64 FROM flow_sites`;
    if (!sites.length) break;
    const rows: (SensorMatch & {
      subject_key: string;
      location_hash: string;
      matched_at: string;
    })[] = [];
    const failures: { subject_key: string; location_hash: string | null; reason: string }[] = [];
    for (const site of sites) {
      const result = site.rejection
        ? { reason: site.rejection, matches: [] }
        : matchSite(site.location, site.segments ?? [], radius);
      if (result.reason || !site.location_hash) {
        failures.push({
          subject_key: site.subject_key,
          location_hash: site.location_hash,
          reason: result.reason ?? "missing_geometry",
        });
        continue;
      }
      matched++;
      for (const binding of result.matches)
        rows.push({
          ...binding,
          subject_key: site.subject_key,
          location_hash: site.location_hash,
          matched_at: now,
        });
    }
    await beforeBatch?.(tx);
    if (failures.length) await tx`INSERT INTO conditions.sensor_match_failure ${tx(failures)}`;
    if (rows.length) await tx`INSERT INTO sensor_matches ${tx(rows)}`;
  }
  await tx`CLOSE flow_sites`;
  return matched;
}

/** Replace the complete set atomically. A missing or ambiguous site must
 * stop contributing even if its old segment still exists in the graph. */
export async function matchSensors(
  sql: postgres.Sql,
  now: () => string,
  opts?: MatchSensorsOptions,
): Promise<MatchSensorsResult> {
  const radius = opts?.maxOffsetM ?? 35;
  if (!Number.isFinite(radius) || radius < 0) throw new RangeError("Invalid sensor offset");
  return deriving(sql, async (tx) => {
    await tx`LOCK TABLE conditions.sensor_segment IN SHARE ROW EXCLUSIVE MODE`;
    const matched = await stageMatches(tx, radius, now(), opts?.beforeBatch);
    // Let in-flight rollups finish before swapping the bindings. Otherwise a
    // refresh using the old snapshot could put the retired speeds back.
    // A speed refresh can hold its read lock longer than the maintenance
    // pool's five seconds. Extend the wait only for this final lock upgrade.
    await tx`SET LOCAL lock_timeout = '2min'`;
    await tx`LOCK TABLE conditions.sensor_segment IN ACCESS EXCLUSIVE MODE`;
    await tx`SET LOCAL lock_timeout TO DEFAULT`;
    await opts?.beforeBatch?.(tx);
    // A vanished subject may no longer have a source to look up. In that case
    // invalidate all sensor contributions on the affected segment.
    await tx`WITH retired AS (
      DELETE FROM conditions.sensor_segment old
      WHERE NOT EXISTS (SELECT FROM sensor_matches m WHERE m.subject_key=old.subject_key
        AND m.segment_id=old.segment_id AND m.location_hash=old.location_hash
        AND m.from_fraction=old.from_fraction AND m.to_fraction=old.to_fraction)
      RETURNING old.segment_id, old.subject_key, old.from_fraction, old.to_fraction
    ), stale AS (
      SELECT DISTINCT r.segment_id, l.source_id FROM retired r
      LEFT JOIN conditions.observation_latest l ON l.subject_key=r.subject_key
    ),
    observations AS (
      DELETE FROM conditions.segment_observation o USING stale s
      WHERE o.segment_id=s.segment_id AND o.source_tier='sensor'
        AND (s.source_id IS NULL OR s.source_id=o.source)
    ), changed_stretches AS (
      -- A newly contributing sensor changes the median just as a lost
      -- sensor does. This statement sees the pre-swap bindings.
      SELECT segment_id,from_fraction,to_fraction FROM retired
      UNION ALL
      SELECT m.segment_id,m.from_fraction,m.to_fraction FROM sensor_matches m
       WHERE m.from_fraction < m.to_fraction AND NOT EXISTS (
         SELECT FROM conditions.sensor_segment old WHERE old.subject_key=m.subject_key
          AND old.segment_id=m.segment_id AND old.location_hash=m.location_hash
          AND old.from_fraction=m.from_fraction AND old.to_fraction=m.to_fraction)
    ), profiles AS (
      DELETE FROM conditions.segment_profile p USING changed_stretches r
      WHERE (p.segment_id,p.from_fraction,p.to_fraction)=(r.segment_id,r.from_fraction,r.to_fraction)
    )
    DELETE FROM conditions.segment_speed v
    WHERE v.segment_id IN (SELECT segment_id FROM stale)
       OR (v.is_estimated AND EXISTS (SELECT FROM stale) AND (
         v.contributing IS NULL OR EXISTS (SELECT FROM stale WHERE source_id IS NULL)
         OR v.contributing && ARRAY(SELECT DISTINCT source_id FROM stale)
       ))`;
    await tx`INSERT INTO conditions.sensor_segment SELECT * FROM sensor_matches
      ON CONFLICT (subject_key,segment_id) DO UPDATE SET
        from_fraction=EXCLUDED.from_fraction,to_fraction=EXCLUDED.to_fraction,
        offset_m=EXCLUDED.offset_m,
        bearing_deg=EXCLUDED.bearing_deg,matched_at=EXCLUDED.matched_at`;
    return { matched };
  });
}
