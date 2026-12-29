import { CONTRIBUTOR_RECEIPT_VERSION, coreLog } from "@openconditions/core";
import type postgres from "postgres";
import {
  READING_LIFETIME_MIN,
  snapshotSpeedCoverage,
  speedState,
  speedTime,
} from "./speed-coverage.js";
import { deriveTravelTimeSpeeds, dropTravelTimeSpeeds } from "./travel-time-speed.js";

type Sql = postgres.Sql;
// fuseSegmentSpeed and propagateSegmentSpeed both need to run against either
// the top-level pool (their own standalone tests) or an already-open
// transaction (refreshSegmentSpeed, which runs them together inside one
// sql.begin so a tile request never lands between one stage's DELETE and its
// INSERT). See the refreshSegmentSpeed doc comment for why that rules out
// either of them opening a nested sql.begin of their own.
type FuseSql = postgres.Sql | postgres.TransactionSql;

export interface WriteSensorObservationsResult {
  /** Rows inserted or updated in `segment_observation` this run. */
  written: number;
}

/**
 * Partition links at each measured boundary. Keep point evidence in its own
 * zero-length group so it neither splits nor changes a surrounding link.
 * Both stages supply "inputs": raw sites before averaging within a source,
 * then observations (including non-sensor tiers) before selecting winners.
 */
function coveredIntervals(sql: FuseSql) {
  return sql`
    cuts AS (
      SELECT segment_id, from_fraction AS pos FROM inputs WHERE from_fraction < to_fraction
      UNION
      SELECT segment_id, to_fraction FROM inputs WHERE from_fraction < to_fraction
    ), intervals AS (
      SELECT segment_id, pos AS lo, lead(pos) OVER (PARTITION BY segment_id ORDER BY pos) AS hi
      FROM cuts
    ), covered AS (
      SELECT i.*, r.lo, r.hi
      FROM inputs i JOIN intervals r USING (segment_id)
      WHERE i.from_fraction <= r.lo AND i.to_fraction >= r.hi
      UNION ALL
      SELECT i.*, i.from_fraction, i.to_fraction FROM inputs i WHERE from_fraction = to_fraction
    )`;
}

/**
 * Average each source's readings over just the intervals they cover.
 * A site contributes its `traffic.speed` and `traffic.los` readings younger
 * than 15 minutes (`observation_latest`, site level), aged from the end of a
 * reading's period, so a 15-minute mean still counts when it is published.
 * A change-only level of service ages from its last confirmation. An HTTP
 * revalidation applies only to series in the most recent publication.
 * The LOS ladder mirrors the flow parsers' `losFromSpeedRatio` exactly,
 * computed on the aggregated means so a segment's classification reflects
 * its overall condition rather than any single site. `free_flow_kph` prefers
 * the free-flow speed of the reading's own baseline and falls back to the
 * segment's `road_segment.free_flow_kph`; when neither is known (e.g. a
 * Trafikverket-style feed with no baseline, on a segment OSM never gave a
 * maxspeed) the ratio and LOS are left `NULL`/`'unknown'`. `expires_at` is
 * the freshest reading's time plus 15 minutes, so the fusion step can drop a
 * source that has gone stale.
 */
export async function writeSensorObservations(
  sql: FuseSql,
  now: () => string,
): Promise<WriteSensorObservationsResult> {
  // A site contributes either a measured speed or, for a declared-LoS feed
  // (Autobahn Verkehrslage), only the level of service it states. Both are
  // admitted; a speed-less site writes NULL current_kph/speed_ratio and takes
  // its los straight from the declared status, aggregated worst-first across
  // the sites in a (segment, source) group (a mix of blocked+queuing fuses to
  // blocked, not the alphabetical max). The declared los, when present, wins
  // over the ratio ladder — and the ladder's ELSE 'stationary' arm is only
  // reached when there is a real mean speed, so an all-declared group never
  // misfuses free_flow to stationary.
  const at = now();
  const rows = await sql`
    WITH locations AS (
      -- A link can span many segments. Read each site once before expanding
      -- its aggregate to the segments in bound.
      SELECT DISTINCT subject_key, location_hash FROM conditions.sensor_segment
    ), raw AS (
      SELECT l.subject_key, l.source_id, l.series_id, l.property, l.value_num, l.value_text,
        (${speedState(sql, at)} = 'fresh' AND f.tombstoned_at IS NULL) AS usable_speed,
        ss.location_hash = md5((l.template->'location')::text) AS same_location,
        (l.reading #>> '{baseline,freeFlow,value}')::double precision AS free_flow,
        l.reading #>> '{baseline,source}' AS baseline_source,
        receipt.contributors AS credit, receipt.id IS NOT NULL AS receipt_complete,
        CASE WHEN receipt.provenance #>> '{attribution,license}' IS NOT NULL
          THEN ARRAY[receipt.provenance #>> '{attribution,license}'] || ARRAY(
            SELECT permission.license FROM jsonb_array_elements(COALESCE(receipt.provenance->'upstream', '[]'::jsonb)) u
            CROSS JOIN LATERAL(VALUES(CASE WHEN u ? 'license' THEN COALESCE(u->>'license','') END),(CASE WHEN u ? 'source' THEN COALESCE(u #>> '{source,attribution,license}','') END)) permission(license)
            WHERE permission.license IS NOT NULL) END AS permission_licenses,
        CASE WHEN l.property = 'traffic.los'
          THEN GREATEST(COALESCE(l.effective_until, l.effective_from), l.los_confirmed_at,
            CASE WHEN l.los_confirmed_at = st.last_publication_at THEN st.last_success_at END)
          ELSE LEAST(${speedTime(sql)}, ${at}::timestamptz) END AS at
      FROM locations ss
      JOIN conditions.observation_latest l ON l.subject_key = ss.subject_key
      JOIN conditions.source s
        ON s.id = l.source_id AND s.domain = 'roads' AND s.product = 'flow'
      LEFT JOIN conditions.feature f ON f.id=l.feature_id
      LEFT JOIN conditions.contributor_receipt receipt ON receipt.id = l.contributor_receipt_id AND receipt.version = ${CONTRIBUTOR_RECEIPT_VERSION}
      LEFT JOIN conditions.source_status st ON st.source = l.source_id
      WHERE l.property IN ('traffic.speed', 'traffic.los')
        AND l.subject_kind='feature' AND l.component_key IS NULL
    ), fresh AS (
      SELECT * FROM raw
       WHERE same_location AND (usable_speed OR (property='traffic.los'
         AND at >= ${at}::timestamptz - make_interval(mins => ${READING_LIFETIME_MIN})))
    ), selected AS (
      SELECT fresh.*,
        max(free_flow) FILTER (WHERE property = 'traffic.speed') OVER (PARTITION BY subject_key, source_id) AS selected_free_flow,
        max(value_text) FILTER (WHERE property = 'traffic.los') OVER (PARTITION BY subject_key, source_id) AS selected_los,
        max(value_num) FILTER (WHERE property = 'traffic.speed') OVER (PARTITION BY subject_key, source_id) AS selected_speed
      FROM fresh
    ), site AS (
      SELECT subject_key, source_id AS source,
        min(series_id) FILTER (WHERE property='traffic.speed') AS speed_site,
        max(value_num) FILTER (WHERE property = 'traffic.speed') AS speed,
        max(free_flow) FILTER (WHERE property = 'traffic.speed') AS free_flow,
        max(value_text) FILTER (WHERE property = 'traffic.los') AS los,
        -- A declared traffic level must not make a measured speed look newer.
        coalesce(max(at) FILTER (WHERE property='traffic.speed'), max(at)) AS observed_at,
        conditions.flow_permission_union(jsonb_agg(to_jsonb(permission_licenses))) AS permission_licenses,
        bool_and(receipt_complete) FILTER (WHERE property = 'traffic.speed' AND value_num = selected_speed) AS speed_complete,
        bool_and(receipt_complete) FILTER (WHERE property = 'traffic.speed' AND free_flow = selected_free_flow) AS free_flow_complete,
        bool_and(receipt_complete) FILTER (WHERE property = 'traffic.los' AND value_text = selected_los) AS los_complete,
        conditions.flow_credit_union(jsonb_agg(credit) FILTER (WHERE property = 'traffic.speed' AND value_num = selected_speed)) AS speed_credit,
        conditions.flow_credit_union(jsonb_agg(credit) FILTER (WHERE property = 'traffic.los' AND value_text = selected_los)) AS los_credit,
        conditions.flow_credit_union(jsonb_agg(credit) FILTER (WHERE free_flow = selected_free_flow AND baseline_source <> 'osm_maxspeed')) AS native_free_flow_credit,
        bool_or(baseline_source = 'osm_maxspeed' AND receipt_complete) FILTER (WHERE free_flow = selected_free_flow) AS baseline_osm,
        bool_or(baseline_source <> 'osm_maxspeed') FILTER (WHERE free_flow = selected_free_flow) AS baseline_native
      FROM selected GROUP BY subject_key, source_id
    ), inputs AS (
      SELECT site.*, ss.segment_id, ss.from_fraction, ss.to_fraction, rs.free_flow_kph AS graph_free_flow,
        COALESCE(site.free_flow, rs.free_flow_kph) AS ff_kph
      FROM site
      JOIN conditions.sensor_segment ss ON ss.subject_key = site.subject_key
      JOIN conditions.road_segment rs ON rs.segment_id = ss.segment_id
      WHERE site.speed IS NOT NULL OR site.los <> 'unknown'
    ), ${coveredIntervals(sql)}, bound AS (
      SELECT covered.*,
        max(CASE WHEN speed IS NULL THEN CASE los
          WHEN 'blocked' THEN 4 WHEN 'stationary' THEN 3 WHEN 'queuing' THEN 2
          WHEN 'heavy' THEN 1 WHEN 'free_flow' THEN 0 ELSE -1 END ELSE -1 END)
          OVER (PARTITION BY segment_id, source, lo, hi) AS worst
      FROM covered
    ), retired AS (
      -- A disappearing reading can merge two neighbouring intervals back
      -- together. Remove obsolete keys in the same statement as the upsert.
      DELETE FROM conditions.segment_observation o
      -- A swept station can lose its final latest row before its old
      -- aggregate expires. Retire our tracked speeds even without a raw row.
      WHERE o.source_tier = 'sensor' AND (o.speed_sites IS NOT NULL OR EXISTS (
        SELECT FROM raw l JOIN conditions.sensor_segment m USING (subject_key)
        WHERE m.segment_id=o.segment_id AND l.source_id=o.source))
      AND NOT EXISTS (
        SELECT FROM bound b WHERE b.segment_id=o.segment_id AND b.source=o.source
          AND b.lo=o.from_fraction AND b.hi=o.to_fraction)
    )
    INSERT INTO conditions.segment_observation
      (segment_id, from_fraction, to_fraction, source, source_tier, speed_sites, current_kph, free_flow_kph, speed_ratio, los, confidence_score, sample_count, observed_at, expires_at, native_field_sources, field_sources, field_contributors, field_lineage_complete, permission_licenses)
    SELECT agg.segment_id, agg.lo, agg.hi, agg.source, 'sensor', agg.speed_sites,
      agg.current_kph, agg.free_flow_kph, agg.speed_ratio,
      CASE
        WHEN agg.declared_rank = 4 THEN 'blocked'
        WHEN agg.declared_rank = 3 THEN 'stationary'
        WHEN agg.declared_rank = 2 THEN 'queuing'
        WHEN agg.declared_rank = 1 THEN 'heavy'
        WHEN agg.declared_rank = 0 THEN 'free_flow'
        WHEN agg.free_flow_kph IS NULL OR agg.free_flow_kph <= 0 THEN 'unknown'
        WHEN agg.current_kph / agg.free_flow_kph >= 0.85 THEN 'free_flow'
        WHEN agg.current_kph / agg.free_flow_kph >= 0.5 THEN 'heavy'
        WHEN agg.current_kph / agg.free_flow_kph >= 0.15 THEN 'queuing'
        ELSE 'stationary'
      END,
      0.9, agg.sample_count, agg.observed_at,
      agg.observed_at + make_interval(mins => ${READING_LIFETIME_MIN}),
      conditions.flow_native_field_sources(agg.field_contributors, agg.source),
      conditions.flow_field_sources(agg.field_contributors), agg.field_contributors, agg.completeness, agg.permission_licenses
    FROM (
      SELECT base.*, jsonb_build_object(
        'speed', COALESCE(speed_complete, current_kph IS NULL),
        'freeFlow', COALESCE(free_flow_complete, free_flow_kph IS NULL),
        'ratio', speed_ratio IS NULL OR (COALESCE(speed_complete,false) AND COALESCE(free_flow_complete,false)),
        'los', CASE WHEN declared_rank >= 0 THEN COALESCE(los_complete,false)
                    ELSE speed_ratio IS NULL OR (COALESCE(speed_complete,false) AND COALESCE(free_flow_complete,false)) END,
        'geometry', true) AS completeness, conditions.flow_known_fields(jsonb_build_object(
        'speed', CASE WHEN current_kph IS NOT NULL THEN speed_credit ELSE '[]'::jsonb END,
        'freeFlow', free_flow_credit,
        'ratio', CASE WHEN speed_ratio IS NOT NULL THEN conditions.flow_credit_union(speed_credit || free_flow_credit) ELSE '[]'::jsonb END,
        'los', CASE WHEN declared_rank >= 0 THEN los_credit
                    WHEN speed_ratio IS NOT NULL THEN conditions.flow_credit_union(speed_credit || free_flow_credit) ELSE '[]'::jsonb END,
        'geometry', conditions.flow_osm_credit())) AS field_contributors
      FROM (
      SELECT site.segment_id, site.lo, site.hi, site.source,
        array_agg(site.speed_site) FILTER (WHERE site.speed IS NOT NULL) AS speed_sites,
        avg(site.speed) AS current_kph,
        avg(site.ff_kph) AS free_flow_kph,
        CASE WHEN avg(site.ff_kph) > 0 AND avg(site.speed) IS NOT NULL
          THEN avg(site.speed) / avg(site.ff_kph) END AS speed_ratio,
        max(site.worst) AS declared_rank,
        count(*) AS sample_count,
        conditions.flow_permission_union(jsonb_agg(to_jsonb(site.permission_licenses))) AS permission_licenses,
        coalesce(max(site.observed_at) FILTER (WHERE site.speed IS NOT NULL), max(site.observed_at)) AS observed_at,
        bool_and(site.speed_complete) FILTER (WHERE site.speed IS NOT NULL) AS speed_complete,
        bool_and(CASE WHEN site.free_flow IS NULL THEN true ELSE site.free_flow_complete END)
          FILTER (WHERE site.ff_kph IS NOT NULL) AS free_flow_complete,
        bool_and(site.los_complete) FILTER (WHERE site.speed IS NULL AND
          CASE site.los WHEN 'blocked' THEN 4 WHEN 'stationary' THEN 3 WHEN 'queuing' THEN 2
            WHEN 'heavy' THEN 1 WHEN 'free_flow' THEN 0 ELSE -1 END = site.worst) AS los_complete,
        conditions.flow_credit_union(jsonb_agg(site.speed_credit)) AS speed_credit,
        conditions.flow_credit_union(jsonb_agg(site.los_credit) FILTER (WHERE site.speed IS NULL AND
          CASE site.los WHEN 'blocked' THEN 4 WHEN 'stationary' THEN 3 WHEN 'queuing' THEN 2
            WHEN 'heavy' THEN 1 WHEN 'free_flow' THEN 0 ELSE -1 END = site.worst)) AS los_credit,
        conditions.flow_credit_union(jsonb_agg(
          (CASE WHEN (site.free_flow IS NULL AND site.graph_free_flow IS NOT NULL) OR site.baseline_osm
             THEN conditions.flow_osm_credit() ELSE '[]'::jsonb END) ||
          (CASE WHEN site.free_flow IS NOT NULL AND site.baseline_native
             THEN site.native_free_flow_credit ELSE '[]'::jsonb END)
        )) AS free_flow_credit
      FROM bound site
      GROUP BY site.segment_id, site.lo, site.hi, site.source
    ) base
    ) agg
    ON CONFLICT (segment_id, source, from_fraction, to_fraction) DO UPDATE SET
      speed_sites=EXCLUDED.speed_sites, current_kph=EXCLUDED.current_kph, free_flow_kph=EXCLUDED.free_flow_kph, speed_ratio=EXCLUDED.speed_ratio,
      los=EXCLUDED.los, confidence_score=EXCLUDED.confidence_score, sample_count=EXCLUDED.sample_count,
      observed_at=EXCLUDED.observed_at, expires_at=EXCLUDED.expires_at,
      native_field_sources=EXCLUDED.native_field_sources, field_lineage_complete=EXCLUDED.field_lineage_complete,
      field_contributors=EXCLUDED.field_contributors, field_sources=EXCLUDED.field_sources, permission_licenses=EXCLUDED.permission_licenses
    RETURNING segment_id`;

  return { written: rows.length };
}

export interface FuseSegmentSpeedResult {
  /** Measured `segment_speed` rows written this run. */
  measured: number;
}

/**
 * Choose the highest tier and then the freshest speed for each interval.
 * A declared level of service can override the colour on that interval.
 * Keep permission checks segment-wide: a restricted source can affect
 * the boundaries even when another source supplies the speed.
 */
export async function fuseSegmentSpeed(
  sql: FuseSql,
  now: () => string,
): Promise<FuseSegmentSpeedResult> {
  const nowIso = now();

  // NULL legacy receipts remain unknown. Non-sensor writers must capture
  // their proven field origins with the measurement, before it reaches fusion.
  await sql`DELETE FROM conditions.segment_speed WHERE is_estimated = false`;

  // Confidence is a producer-derived class, not segment_observation.confidence_score:
  // measured credits the selected speed input when present, otherwise the
  // selected declared LOS ties. Estimated confidence also depends on the OSM
  // geometry used to bind/propagate that donor, even with no target baseline.
  // A column-level merge, not a single-row winner. The speed fields
  // (current_kph/free_flow_kph/speed_ratio) come from the best speed-bearing
  // observation on the segment (highest tier, then freshest); `los` is
  // overridden by a declared-LoS observation when one covers the segment
  // (worst-first across declared sites), else it falls back to the speed row's
  // los. This keeps a co-located measured speed alive on a both-covered segment
  // (so /segments/speed.csv still routes it) while letting the operator's own
  // congestion state paint the overlay. A declared-only segment emits a row with
  // NULL current_kph — filtered out of the routing CSV downstream but coloured
  // by los on the overlay.
  //
  // Deliberate consequence: a declared-only row (is_estimated=false, NULL kph)
  // blocks propagateSegmentSpeed from lending an adjacent measured segment's
  // speed onto it (propagate skips any segment that already has a row). So a
  // segment with only a declared jam is coloured by that jam and does NOT route,
  // rather than showing a neighbour's (possibly free-flow) estimate — the
  // operator's authoritative los wins over an inferred speed. Revisit only if a
  // declared-los + propagated-speed hybrid is ever wanted.
  const rows = await sql`
    WITH inputs AS (
      SELECT * FROM conditions.segment_observation o
      WHERE o.expires_at IS NULL OR o.expires_at > ${nowIso}::timestamptz
    ), ${coveredIntervals(sql)},
    permissions AS (
      SELECT segment_id, conditions.flow_permission_union(jsonb_agg(to_jsonb(permission_licenses))) AS licenses
      FROM inputs GROUP BY segment_id
    ),
    speed AS (
      SELECT DISTINCT ON (segment_id, lo, hi)
        segment_id, lo, hi, source, speed_sites, current_kph, free_flow_kph, speed_ratio, los AS speed_los, source_tier, observed_at,
        field_contributors, native_field_sources, field_lineage_complete
      FROM covered
      WHERE current_kph IS NOT NULL
      ORDER BY segment_id, lo, hi,
        CASE source_tier WHEN 'authoritative' THEN 0 WHEN 'sensor' THEN 1 WHEN 'peer' THEN 2 WHEN 'crowd' THEN 3 ELSE 4 END,
        observed_at DESC, source
    ),
    declared AS (
      SELECT segment_id, lo, hi,
        max(CASE los WHEN 'blocked' THEN 4 WHEN 'stationary' THEN 3 WHEN 'queuing' THEN 2
                     WHEN 'heavy' THEN 1 WHEN 'free_flow' THEN 0 ELSE -1 END) AS los_rank,
        max(observed_at) AS observed_at,
        (array_agg(source_tier ORDER BY observed_at DESC))[1] AS source_tier
      FROM covered
      WHERE current_kph IS NULL AND los <> 'unknown'
      GROUP BY segment_id, lo, hi
    ),
    declared_lineage AS (
      SELECT l.segment_id, l.lo, l.hi, conditions.flow_credit_union(jsonb_agg(l.field_contributors->'los')) AS credits,
        jsonb_agg(DISTINCT l.source ORDER BY l.source) AS native_ids,
        bool_and(COALESCE((l.field_lineage_complete->>'los')::boolean, l.field_contributors ? 'los', false)) AS complete
      FROM covered l JOIN declared d USING (segment_id, lo, hi)
      WHERE l.current_kph IS NULL AND CASE l.los WHEN 'blocked' THEN 4 WHEN 'stationary' THEN 3
        WHEN 'queuing' THEN 2 WHEN 'heavy' THEN 1 WHEN 'free_flow' THEN 0 ELSE -1 END = d.los_rank
      GROUP BY l.segment_id, l.lo, l.hi
    ),
    segs AS (
      SELECT segment_id, lo, hi FROM speed
      UNION
      SELECT segment_id, lo, hi FROM declared
    )
    INSERT INTO conditions.segment_speed
      (segment_id, from_fraction, to_fraction, speed_sites, current_kph, free_flow_kph, speed_ratio, los, confidence, source_tier, contributing, is_estimated, observed_at, updated_at, native_field_sources, field_sources, field_contributors, field_lineage_complete, permission_licenses)
    SELECT
      segs.segment_id, segs.lo, segs.hi, sp.speed_sites, sp.current_kph, sp.free_flow_kph, sp.speed_ratio,
      COALESCE(
        CASE d.los_rank WHEN 4 THEN 'blocked' WHEN 3 THEN 'stationary' WHEN 2 THEN 'queuing'
                        WHEN 1 THEN 'heavy' WHEN 0 THEN 'free_flow' ELSE NULL END,
        sp.speed_los
      ),
      'measured', COALESCE(sp.source_tier, d.source_tier),
      ARRAY(SELECT DISTINCT source FROM conditions.segment_observation o2
            WHERE o2.segment_id = segs.segment_id AND (o2.expires_at IS NULL OR o2.expires_at > ${nowIso}::timestamptz)),
      false, COALESCE(sp.observed_at, d.observed_at), ${nowIso},
      lineage.native_fields, conditions.flow_field_sources(lineage.fields), lineage.fields, lineage.completeness,
      permissions.licenses
    FROM segs
    JOIN permissions ON permissions.segment_id = segs.segment_id
    LEFT JOIN speed sp ON (sp.segment_id, sp.lo, sp.hi) = (segs.segment_id, segs.lo, segs.hi)
    LEFT JOIN declared d ON (d.segment_id, d.lo, d.hi) = (segs.segment_id, segs.lo, segs.hi)
    LEFT JOIN declared_lineage ON (declared_lineage.segment_id, declared_lineage.lo, declared_lineage.hi) = (segs.segment_id, segs.lo, segs.hi)
    CROSS JOIN LATERAL (
      SELECT (CASE WHEN d.los_rank IS NOT NULL THEN COALESCE(sp.field_contributors, '{}'::jsonb) - 'los'
        ELSE COALESCE(sp.field_contributors, '{}'::jsonb) END) || jsonb_build_object(
        'geometry', conditions.flow_osm_credit()) ||
        CASE WHEN d.los_rank IS NOT NULL AND jsonb_array_length(declared_lineage.credits) > 0 THEN jsonb_build_object('los', declared_lineage.credits)
             ELSE '{}'::jsonb END ||
        CASE WHEN sp.current_kph IS NOT NULL AND sp.field_contributors ? 'speed'
          THEN jsonb_build_object('confidence', sp.field_contributors->'speed')
          WHEN sp.current_kph IS NULL AND jsonb_array_length(declared_lineage.credits) > 0
          THEN jsonb_build_object('confidence', declared_lineage.credits)
          ELSE '{}'::jsonb END AS fields,
      COALESCE(sp.field_lineage_complete, '{}'::jsonb) || jsonb_build_object(
        'geometry', true,
        'speed', COALESCE((sp.field_lineage_complete->>'speed')::boolean, sp.field_contributors ? 'speed', sp.current_kph IS NULL),
        'freeFlow', COALESCE((sp.field_lineage_complete->>'freeFlow')::boolean, sp.field_contributors ? 'freeFlow', sp.free_flow_kph IS NULL),
        'ratio', COALESCE((sp.field_lineage_complete->>'ratio')::boolean, sp.field_contributors ? 'ratio', sp.speed_ratio IS NULL),
        'los', CASE WHEN d.los_rank IS NOT NULL THEN declared_lineage.complete
          ELSE COALESCE((sp.field_lineage_complete->>'los')::boolean, sp.field_contributors ? 'los', sp.speed_los IS NULL OR sp.speed_los = 'unknown') END,
        'confidence', CASE WHEN sp.current_kph IS NOT NULL THEN COALESCE((sp.field_lineage_complete->>'speed')::boolean, sp.field_contributors ? 'speed', false)
          ELSE COALESCE(declared_lineage.complete,false) END) AS completeness,
      COALESCE(sp.native_field_sources, '{}'::jsonb) ||
        CASE WHEN sp.current_kph IS NOT NULL THEN jsonb_build_object('speed', jsonb_build_array(sp.source))
          ELSE '{}'::jsonb END || jsonb_build_object(
        'geometry', jsonb_build_array('openstreetmap'),
        'los', CASE WHEN d.los_rank IS NOT NULL THEN declared_lineage.native_ids
                    ELSE COALESCE(sp.native_field_sources->'los', '[]'::jsonb) END) ||
        CASE WHEN sp.current_kph IS NOT NULL THEN jsonb_build_object('confidence', jsonb_build_array(sp.source))
          ELSE jsonb_build_object('confidence', declared_lineage.native_ids) END AS native_fields
    ) lineage
    ON CONFLICT (segment_id, from_fraction, to_fraction) DO UPDATE SET
      speed_sites=EXCLUDED.speed_sites, current_kph=EXCLUDED.current_kph, free_flow_kph=EXCLUDED.free_flow_kph, speed_ratio=EXCLUDED.speed_ratio,
      los=EXCLUDED.los, confidence='measured', source_tier=EXCLUDED.source_tier, contributing=EXCLUDED.contributing,
      is_estimated=false, observed_at=EXCLUDED.observed_at, updated_at=EXCLUDED.updated_at,
      native_field_sources=EXCLUDED.native_field_sources, field_sources=EXCLUDED.field_sources,
      field_contributors=EXCLUDED.field_contributors, field_lineage_complete=EXCLUDED.field_lineage_complete, permission_licenses=EXCLUDED.permission_licenses
    RETURNING segment_id`;

  return { measured: rows.length };
}

export interface PropagateSegmentSpeedOptions {
  /** Endpoint-adjacency tolerance in meters for treating a neighbor as a continuation. Defaults to 50. */
  withinM?: number;
  /** Longest neighbor a single measured segment may lend its speed onto, in meters. Defaults to 3000 (see the module doc comment for the FHWA/PeMS grounding). */
  maxNeighborM?: number;
}

export interface PropagateSegmentSpeedResult {
  /** Estimated `segment_speed` rows written this run. */
  estimated: number;
}

/**
 * Fills same-`ref`/`highway` gap segments one hop out from a measured
 * neighbor, run AFTER `fuseSegmentSpeed`. A measured segment lends its
 * absolute `current_kph` onward; the ratio and LOS are recomputed against
 * the *target's own* `free_flow_kph`, not the source's. Every estimated row
 * is deleted and rewritten from scratch each sweep — `ON CONFLICT DO
 * NOTHING` alone would let a stale estimate outlive the measurement that
 * produced it, since nothing else would ever refresh or clear that row. A
 * neighbor only qualifies as a continuation when its start touches the
 * measured segment's end (or vice versa) via `ST_DWithin` on the endpoints
 * specifically — checking the whole geometries would also reach the
 * opposite carriageway of a divided highway, which sits a lane-width away
 * under the same `ref`+`highway`. An endpoint-adjacent neighbor whose
 * overall bearing runs opposite (within a 360°-wraparound-aware 60°) is
 * rejected too, since a junction can still let the opposite-direction
 * segment (or the reversed twin of the same bidirectional way) share an
 * endpoint. Neighbors longer than `maxNeighborM` are excluded so one sensor
 * reading is never stretched across a long, likely-heterogeneous stretch of
 * road. A segment that already has any `segment_speed` row — measured or
 * estimated — is left alone; measured rows always win. An estimate keeps its
 * measurement's `contributing` sources, so the public scope withholds it
 * wherever it withholds the measurement.
 *
 * Runs its DELETE and INSERT directly against whatever `sql` it is given,
 * rather than wrapping them in an internal `sql.begin` — when called from
 * `refreshSegmentSpeed` that `sql` is already an open transaction
 * (`postgres.TransactionSql`), which exposes `savepoint`, not `begin`, so a
 * second top-level transaction can't be opened there; the outer transaction
 * already gives the DELETE+INSERT here the atomicity it needs. Its own
 * standalone tests call it with the top-level pool instead, where the two
 * statements just run sequentially, which is fine since those tests only
 * assert on state after the call returns, not on interleaving.
 */
export async function propagateSegmentSpeed(
  sql: FuseSql,
  now: () => string,
  opts?: PropagateSegmentSpeedOptions,
): Promise<PropagateSegmentSpeedResult> {
  const withinM = opts?.withinM ?? 50;
  const maxNeighborM = opts?.maxNeighborM ?? 3000;
  const nowIso = now();

  await sql`DELETE FROM conditions.segment_speed WHERE is_estimated = true`;

  const rows = await sql`
    INSERT INTO conditions.segment_speed
      (from_fraction, to_fraction, segment_id, current_kph, free_flow_kph, speed_ratio, los, confidence, source_tier, contributing, is_estimated, observed_at, updated_at, native_field_sources, field_sources, field_contributors, field_lineage_complete, permission_licenses)
    SELECT DISTINCT ON (nb.segment_id)
      0,1,nb.segment_id, m.current_kph, nb.free_flow_kph,
      CASE WHEN nb.free_flow_kph > 0 THEN m.current_kph / nb.free_flow_kph END,
      CASE WHEN nb.free_flow_kph IS NULL OR nb.free_flow_kph <= 0 THEN 'unknown'
           WHEN m.current_kph / nb.free_flow_kph >= 0.85 THEN 'free_flow'
           WHEN m.current_kph / nb.free_flow_kph >= 0.5  THEN 'heavy'
           WHEN m.current_kph / nb.free_flow_kph >= 0.15 THEN 'queuing'
           ELSE 'stationary' END,
      'estimated', 'sensor', m.contributing, true, m.observed_at, ${nowIso},
      lineage.native_fields, conditions.flow_field_sources(lineage.fields), lineage.fields, lineage.completeness, m.permission_licenses
    FROM conditions.segment_speed m
    JOIN conditions.road_segment ms ON ms.segment_id = m.segment_id
    JOIN conditions.road_segment nb
      ON nb.ref = ms.ref AND nb.highway = ms.highway AND nb.segment_id <> ms.segment_id
     AND nb.length_m <= ${maxNeighborM}
     AND ( ST_DWithin(ST_EndPoint(ms.geom)::geography, ST_StartPoint(nb.geom)::geography, ${withinM})
        OR ST_DWithin(ST_StartPoint(ms.geom)::geography, ST_EndPoint(nb.geom)::geography, ${withinM}) )
    CROSS JOIN LATERAL (
      SELECT abs(degrees(ST_Azimuth(ST_StartPoint(ms.geom), ST_EndPoint(ms.geom)))
               - degrees(ST_Azimuth(ST_StartPoint(nb.geom), ST_EndPoint(nb.geom)))) AS d
    ) bearing
    CROSS JOIN LATERAL (
      SELECT CASE WHEN nb.free_flow_kph IS NOT NULL THEN conditions.flow_osm_credit() ELSE '[]'::jsonb END AS ff,
        CASE WHEN nb.free_flow_kph > 0 THEN conditions.flow_credit_union(
          COALESCE(m.field_contributors->'speed', '[]'::jsonb) || conditions.flow_osm_credit()) ELSE '[]'::jsonb END AS ratio
    ) target
    CROSS JOIN LATERAL (
      SELECT conditions.flow_known_fields(jsonb_build_object(
        'freeFlow', target.ff, 'geometry', conditions.flow_osm_credit(),
        'speed', COALESCE(m.field_contributors->'speed','[]'::jsonb),
        'ratio', target.ratio, 'los', target.ratio,
        'confidence', conditions.flow_credit_union(COALESCE(m.field_contributors->'speed','[]'::jsonb) || conditions.flow_osm_credit()))) AS fields,
      jsonb_build_object('geometry',true,'freeFlow',true,
        'speed', COALESCE((m.field_lineage_complete->>'speed')::boolean,m.field_contributors ? 'speed',false),
        'ratio', nb.free_flow_kph IS NULL OR nb.free_flow_kph <= 0 OR COALESCE((m.field_lineage_complete->>'speed')::boolean,m.field_contributors ? 'speed',false),
        'los', nb.free_flow_kph IS NULL OR nb.free_flow_kph <= 0 OR COALESCE((m.field_lineage_complete->>'speed')::boolean,m.field_contributors ? 'speed',false),
        'confidence', COALESCE((m.field_lineage_complete->>'speed')::boolean,m.field_contributors ? 'speed',false)) AS completeness,
      jsonb_build_object('freeFlow', CASE WHEN nb.free_flow_kph IS NOT NULL THEN jsonb_build_array('openstreetmap') ELSE '[]'::jsonb END,
        'geometry', jsonb_build_array('openstreetmap')) || CASE WHEN m.native_field_sources ? 'speed' THEN jsonb_build_object(
        'speed', m.native_field_sources->'speed',
        'confidence', m.native_field_sources->'speed' || jsonb_build_array('openstreetmap'),
        'ratio', CASE WHEN nb.free_flow_kph > 0 THEN m.native_field_sources->'speed' || jsonb_build_array('openstreetmap') ELSE '[]'::jsonb END,
        'los', CASE WHEN nb.free_flow_kph > 0 THEN m.native_field_sources->'speed' || jsonb_build_array('openstreetmap') ELSE '[]'::jsonb END)
        ELSE '{}'::jsonb END AS native_fields
    ) lineage
    LEFT JOIN conditions.segment_speed ex ON ex.segment_id = nb.segment_id
    WHERE m.is_estimated = false AND m.from_fraction=0 AND m.to_fraction=1
      AND ex.segment_id IS NULL AND m.current_kph IS NOT NULL
      AND least(bearing.d, 360 - bearing.d) <= 60
    ORDER BY nb.segment_id, ST_Distance(nb.geom::geography, ms.geom::geography)
    ON CONFLICT (segment_id, from_fraction, to_fraction) DO NOTHING
    RETURNING segment_id`;

  return { estimated: rows.length };
}

export interface RefreshSegmentSpeedResult {
  /** `segment_observation` rows written by writeSensorObservations. */
  written: number;
  /** Measured `segment_speed` rows written by fuseSegmentSpeed. */
  measured: number;
  /** Estimated `segment_speed` rows written by propagateSegmentSpeed. */
  estimated: number;
  /** Routes whose travel time became a routing speed; always 0 unless opted in. */
  travelTimes: number;
}

/**
 * Bounds each statement of what is optional in a refresh, without relaxing a
 * shorter timeout or changing the pool default.
 */
async function limitStatements(tx: postgres.TransactionSql): Promise<void> {
  await tx`SELECT set_config('statement_timeout','10s',true)
    WHERE current_setting('statement_timeout')::interval NOT BETWEEN interval '1 ms' AND interval '10 seconds'`;
}

/**
 * The scheduled entry point for the whole segment-speed surface: write fresh
 * sensor observations, then run fuse and propagate together inside one
 * transaction. fuseSegmentSpeed and propagateSegmentSpeed each start with a
 * DELETE before their INSERT/SELECT, so without one enclosing transaction
 * here a tile request landing between one stage's DELETE and its matching
 * INSERT would see a momentarily empty `segment_speed` table. The whole
 * sequence is one try/catch — a failure anywhere (a bad feed row, a
 * transient DB error) is logged and yields all-zero counts for that cycle
 * rather than throwing, so one bad sweep can never take the scheduler
 * process down with it. On success the counts are logged at info level —
 * the ops signal that the surface is still alive.
 *
 * With `travelTimes` the same transaction then derives routing speeds from
 * travel times, in a table of their own and against the measurements just
 * fused. A failure there costs the travel times of one cycle, nothing else.
 */
export async function refreshSegmentSpeed(
  sql: Sql,
  now: () => string,
  opts: { travelTimes?: boolean } = {},
): Promise<RefreshSegmentSpeedResult> {
  try {
    const { written, measured, estimated, travelTimes } = await sql.begin(
      "isolation level repeatable read",
      async (tx) => {
        // LOCK must precede the first snapshot-taking statement. A refresh
        // queued behind a binding swap must see the newly committed graph.
        await tx`LOCK TABLE conditions.sensor_segment IN ACCESS SHARE MODE`;
        const at = now();
        const clock = () => at;
        const { written } = await writeSensorObservations(tx, clock);
        const { measured } = await fuseSegmentSpeed(tx, clock);
        const { estimated } = await propagateSegmentSpeed(tx, clock);
        let travelTimes = 0;
        try {
          // A savepoint each: a derivation that fails leaves none, not the last ones.
          await tx.savepoint(dropTravelTimeSpeeds);
          if (opts.travelTimes) {
            travelTimes = await tx.savepoint(async (sp) => {
              await limitStatements(sp);
              return deriveTravelTimeSpeeds(sp, at);
            });
          }
        } catch (err) {
          coreLog.warn("[ingest] travel-time speeds unavailable:", err);
        }
        // Diagnostic failure must never prevent publication. The previous
        // snapshot retains its own timestamp if it cannot be replaced.
        try {
          await tx.savepoint(async (sp) => {
            // Last operation before commit.
            await limitStatements(sp);
            await snapshotSpeedCoverage(sp, at);
          });
        } catch (err) {
          coreLog.warn("[ingest] speed coverage unavailable:", err);
        }
        return { written, measured, estimated, travelTimes };
      },
    );
    coreLog.info(
      `[ingest] segment-speed refresh: written ${written}, measured ${measured}, estimated ${estimated}` +
        (opts.travelTimes ? `, travel times ${travelTimes}` : ""),
    );
    return { written, measured, estimated, travelTimes };
  } catch (err) {
    coreLog.error("[ingest] segment-speed refresh failed:", err);
    return { written: 0, measured: 0, estimated: 0, travelTimes: 0 };
  }
}
