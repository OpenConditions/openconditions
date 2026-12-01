import { CONTRIBUTOR_RECEIPT_VERSION } from "@openconditions/core";
import type postgres from "postgres";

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

/** How long a site's reading stands for its segment. */
const READING_LIFETIME_MIN = 15;

/**
 * Writes one `segment_observation` row per (segment, feed source), tier
 * `'sensor'` — the multi-source/crowd/federation fusion seam (see the
 * `segmentObservation` schema doc comment). Also records speed-only cohort,
 * reading digest, site keys, timestamp, and speed-only receipt/permission
 * metadata so downstream trend & anomaly tracking never conflates declared-LOS
 * co-observers with measured speeds.
 */
export async function writeSensorObservations(
  sql: Sql,
  now: () => string,
): Promise<WriteSensorObservationsResult> {
  const rows = await sql`
    WITH raw AS (
      SELECT l.subject_key, l.source_id, l.property, l.value_num, l.value_text,
        (l.reading #>> '{baseline,freeFlow,value}')::double precision AS free_flow,
        l.reading #>> '{baseline,source}' AS baseline_source,
        receipt.id AS receipt_id,
        receipt.contributors AS credit, receipt.id IS NOT NULL AS receipt_complete,
        CASE WHEN receipt.provenance #>> '{attribution,license}' IS NOT NULL
          THEN ARRAY[receipt.provenance #>> '{attribution,license}'] || ARRAY(
            SELECT permission.license FROM jsonb_array_elements(COALESCE(receipt.provenance->'upstream', '[]'::jsonb)) u
            CROSS JOIN LATERAL(VALUES(CASE WHEN u ? 'license' THEN COALESCE(u->>'license','') END),(CASE WHEN u ? 'source' THEN COALESCE(u #>> '{source,attribution,license}','') END)) permission(license)
            WHERE permission.license IS NOT NULL) END AS permission_licenses,
        COALESCE(l.effective_until, l.effective_from) AS input_at,
        CASE WHEN l.property = 'traffic.los'
          THEN GREATEST(COALESCE(l.effective_until, l.effective_from), st.last_success_at)
          ELSE COALESCE(l.effective_until, l.effective_from) END AS at
      FROM conditions.sensor_segment ss
      JOIN conditions.observation_latest l ON l.subject_key = ss.subject_key
      JOIN conditions.source s
        ON s.id = l.source_id AND s.domain = 'roads' AND s.product = 'flow'
      LEFT JOIN conditions.contributor_receipt receipt ON receipt.id = l.contributor_receipt_id AND receipt.version = ${CONTRIBUTOR_RECEIPT_VERSION}
      LEFT JOIN conditions.source_status st ON st.source = l.source_id
      WHERE l.property IN ('traffic.speed', 'traffic.los')
    ), fresh AS (
      SELECT * FROM raw
       WHERE at >= ${now()}::timestamptz - make_interval(mins => ${READING_LIFETIME_MIN})
    ), selected AS (
      SELECT fresh.*,
        max(free_flow) FILTER (WHERE property = 'traffic.speed') OVER (PARTITION BY subject_key, source_id) AS selected_free_flow,
        max(value_text) FILTER (WHERE property = 'traffic.los') OVER (PARTITION BY subject_key, source_id) AS selected_los,
        max(value_num) FILTER (WHERE property = 'traffic.speed') OVER (PARTITION BY subject_key, source_id) AS selected_speed
      FROM fresh
    ), site AS (
      SELECT subject_key, source_id AS source,
        max(value_num) FILTER (WHERE property = 'traffic.speed') AS speed,
        max(free_flow) FILTER (WHERE property = 'traffic.speed') AS free_flow,
        max(value_text) FILTER (WHERE property = 'traffic.los') AS los,
        max(at) AS observed_at,
        max(input_at) FILTER (WHERE property = 'traffic.speed' AND value_num = selected_speed) AS speed_observed_at,
        conditions.flow_permission_union(jsonb_agg(to_jsonb(permission_licenses))) AS permission_licenses,
        conditions.flow_permission_union(
          jsonb_agg(to_jsonb(permission_licenses)) FILTER (WHERE property = 'traffic.speed' AND value_num = selected_speed)
        ) AS speed_permission_licenses,
        array_agg(DISTINCT receipt_id ORDER BY receipt_id) FILTER (WHERE property = 'traffic.speed' AND value_num = selected_speed AND receipt_id IS NOT NULL) AS speed_receipt_ids,
        bool_and(receipt_complete) FILTER (WHERE property = 'traffic.speed' AND value_num = selected_speed) AS speed_complete,
        bool_and(receipt_complete) FILTER (WHERE property = 'traffic.speed' AND free_flow = selected_free_flow) AS free_flow_complete,
        bool_and(receipt_complete) FILTER (WHERE property = 'traffic.los' AND value_text = selected_los) AS los_complete,
        conditions.flow_credit_union(jsonb_agg(credit) FILTER (WHERE property = 'traffic.speed' AND value_num = selected_speed)) AS speed_credit,
        conditions.flow_credit_union(jsonb_agg(credit) FILTER (WHERE property = 'traffic.los' AND value_text = selected_los)) AS los_credit,
        conditions.flow_credit_union(jsonb_agg(credit) FILTER (WHERE free_flow = selected_free_flow AND baseline_source <> 'osm_maxspeed')) AS native_free_flow_credit,
        bool_or(baseline_source = 'osm_maxspeed' AND receipt_complete) FILTER (WHERE free_flow = selected_free_flow) AS baseline_osm,
        bool_or(baseline_source <> 'osm_maxspeed') FILTER (WHERE free_flow = selected_free_flow) AS baseline_native
      FROM selected GROUP BY subject_key, source_id
    ), bound AS (
      SELECT site.*, ss.segment_id, rs.free_flow_kph AS graph_free_flow,
        COALESCE(site.free_flow, rs.free_flow_kph) AS ff_kph,
        max(CASE WHEN site.speed IS NULL THEN CASE site.los
          WHEN 'blocked' THEN 4 WHEN 'stationary' THEN 3 WHEN 'queuing' THEN 2
          WHEN 'heavy' THEN 1 WHEN 'free_flow' THEN 0 ELSE -1 END ELSE -1 END)
          OVER (PARTITION BY ss.segment_id, site.source) AS worst
      FROM site
      JOIN conditions.sensor_segment ss ON ss.subject_key = site.subject_key
      JOIN conditions.road_segment rs ON rs.segment_id = ss.segment_id
      WHERE site.speed IS NOT NULL OR site.los <> 'unknown'
    )
    INSERT INTO conditions.segment_observation
      (segment_id, source, source_tier, current_kph, free_flow_kph, speed_ratio, los, confidence_score, sample_count,
       observed_at, expires_at, native_field_sources, field_sources, field_contributors, field_lineage_complete, permission_licenses,
       speed_observed_at, speed_cohort_key, speed_reading_digest, speed_site_keys, speed_receipt_ids, speed_lineage_complete, speed_permission_licenses)
    SELECT agg.segment_id, agg.source, 'sensor',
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
      conditions.flow_field_sources(agg.field_contributors), agg.field_contributors, agg.completeness, agg.permission_licenses,
      agg.speed_observed_at, agg.speed_cohort_key, agg.speed_reading_digest, agg.speed_site_keys,
      agg.speed_receipt_ids, agg.speed_complete, agg.speed_permission_licenses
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
      SELECT site.segment_id, site.source,
        avg(site.speed) AS current_kph,
        avg(site.ff_kph) AS free_flow_kph,
        CASE WHEN avg(site.ff_kph) > 0 AND avg(site.speed) IS NOT NULL
          THEN avg(site.speed) / avg(site.ff_kph) END AS speed_ratio,
        max(
          CASE WHEN site.speed IS NULL THEN
            CASE site.los
              WHEN 'blocked' THEN 4 WHEN 'stationary' THEN 3 WHEN 'queuing' THEN 2
              WHEN 'heavy' THEN 1 WHEN 'free_flow' THEN 0 ELSE -1 END
          ELSE -1 END
        ) AS declared_rank,
        count(*) AS sample_count,
        conditions.flow_permission_union(jsonb_agg(to_jsonb(site.permission_licenses))) AS permission_licenses,
        max(site.observed_at) AS observed_at,
        max(site.speed_observed_at) FILTER (WHERE site.speed IS NOT NULL) AS speed_observed_at,
        CASE WHEN count(*) FILTER (WHERE site.speed IS NOT NULL) > 0 THEN
          site.source || '|' || string_agg(site.subject_key, ',' ORDER BY site.subject_key) FILTER (WHERE site.speed IS NOT NULL)
        END AS speed_cohort_key,
        CASE WHEN count(*) FILTER (WHERE site.speed IS NOT NULL) > 0 THEN
          encode(
            sha256(convert_to(
              string_agg(
                site.subject_key || '=' || round(site.speed::numeric, 3)::text || '@' ||
                  to_char(site.speed_observed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
                '|' ORDER BY site.subject_key
              ) FILTER (WHERE site.speed IS NOT NULL),
              'UTF8'
            )),
            'hex'
          )
        END AS speed_reading_digest,
        array_agg(site.subject_key ORDER BY site.subject_key) FILTER (WHERE site.speed IS NOT NULL) AS speed_site_keys,
        CASE WHEN count(*) FILTER (WHERE site.speed IS NOT NULL) > 0 THEN
          ARRAY(
            SELECT DISTINCT rid
            FROM jsonb_array_elements_text(
              jsonb_path_query_array(
                COALESCE(jsonb_agg(site.speed_receipt_ids) FILTER (WHERE site.speed IS NOT NULL), '[]'::jsonb),
                '$[*][*]'
              )
            ) rid
            WHERE rid IS NOT NULL
            ORDER BY rid
          )
        END AS speed_receipt_ids,
        conditions.flow_permission_union(
          jsonb_agg(to_jsonb(site.speed_permission_licenses)) FILTER (WHERE site.speed IS NOT NULL)
        ) AS speed_permission_licenses,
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
      GROUP BY site.segment_id, site.source
    ) base
    ) agg
    ON CONFLICT (segment_id, source) DO UPDATE SET
      current_kph=EXCLUDED.current_kph, free_flow_kph=EXCLUDED.free_flow_kph, speed_ratio=EXCLUDED.speed_ratio,
      los=EXCLUDED.los, confidence_score=EXCLUDED.confidence_score, sample_count=EXCLUDED.sample_count,
      observed_at=EXCLUDED.observed_at, expires_at=EXCLUDED.expires_at,
      native_field_sources=EXCLUDED.native_field_sources, field_lineage_complete=EXCLUDED.field_lineage_complete,
      field_contributors=EXCLUDED.field_contributors, field_sources=EXCLUDED.field_sources, permission_licenses=EXCLUDED.permission_licenses,
      speed_observed_at=EXCLUDED.speed_observed_at, speed_cohort_key=EXCLUDED.speed_cohort_key,
      speed_reading_digest=EXCLUDED.speed_reading_digest, speed_site_keys=EXCLUDED.speed_site_keys,
      speed_receipt_ids=EXCLUDED.speed_receipt_ids, speed_lineage_complete=EXCLUDED.speed_lineage_complete,
      speed_permission_licenses=EXCLUDED.speed_permission_licenses
    RETURNING segment_id`;

  return { written: rows.length };
}

export interface FuseSegmentSpeedResult {
  /** Measured `segment_speed` rows written this run. */
  measured: number;
  /** Measured `segment_speed_public` rows written this run. */
  measuredPublic: number;
}

async function fuseIntoTable(
  sql: FuseSql,
  target: "segment_speed" | "segment_speed_public",
  publicOnly: boolean,
  nowIso: string,
): Promise<number> {
  const tableRef =
    target === "segment_speed"
      ? sql`conditions.segment_speed`
      : sql`conditions.segment_speed_public`;
  await sql`DELETE FROM ${tableRef} WHERE is_estimated = false`;

  const publicFilter = publicOnly
    ? sql`
        AND conditions.flow_public_licenses(o.permission_licenses)
        AND EXISTS (
          SELECT 1 FROM conditions.source src
          WHERE src.id = o.source
            AND NOT src.restricted
            AND src.license IS NOT NULL
            AND EXISTS (SELECT 1 FROM conditions.public_license_policy p WHERE p.license = src.license)
        )`
    : sql``;

  const rows = await sql`
    WITH live AS (
      SELECT o.* FROM conditions.segment_observation o
      WHERE (o.expires_at IS NULL OR o.expires_at > ${nowIso}::timestamptz)
      ${publicFilter}
    ),
    permissions AS (
      SELECT segment_id,
        conditions.flow_permission_union(jsonb_agg(to_jsonb(permission_licenses))) AS licenses,
        array_agg(DISTINCT source ORDER BY source) AS contributing
      FROM live GROUP BY segment_id
    ),
    speed AS (
      SELECT DISTINCT ON (segment_id)
        segment_id, source, current_kph, free_flow_kph, speed_ratio, los AS speed_los, source_tier, observed_at,
        field_contributors, native_field_sources, field_lineage_complete,
        speed_observed_at, speed_cohort_key, speed_reading_digest, speed_site_keys,
        speed_receipt_ids, speed_lineage_complete, speed_permission_licenses
      FROM live
      WHERE current_kph IS NOT NULL
      ORDER BY segment_id,
        CASE source_tier WHEN 'authoritative' THEN 0 WHEN 'sensor' THEN 1 WHEN 'peer' THEN 2 WHEN 'crowd' THEN 3 ELSE 4 END,
        observed_at DESC, source
    ),
    declared AS (
      SELECT segment_id,
        max(CASE los WHEN 'blocked' THEN 4 WHEN 'stationary' THEN 3 WHEN 'queuing' THEN 2
                     WHEN 'heavy' THEN 1 WHEN 'free_flow' THEN 0 ELSE -1 END) AS los_rank,
        max(observed_at) AS observed_at,
        (array_agg(source_tier ORDER BY observed_at DESC))[1] AS source_tier
      FROM live
      WHERE current_kph IS NULL AND los <> 'unknown'
      GROUP BY segment_id
    ),
    declared_lineage AS (
      SELECT l.segment_id, conditions.flow_credit_union(jsonb_agg(l.field_contributors->'los')) AS credits,
        jsonb_agg(DISTINCT l.source ORDER BY l.source) AS native_ids,
        bool_and(COALESCE((l.field_lineage_complete->>'los')::boolean, l.field_contributors ? 'los', false)) AS complete
      FROM live l JOIN declared d ON d.segment_id = l.segment_id
      WHERE l.current_kph IS NULL AND CASE l.los WHEN 'blocked' THEN 4 WHEN 'stationary' THEN 3
        WHEN 'queuing' THEN 2 WHEN 'heavy' THEN 1 WHEN 'free_flow' THEN 0 ELSE -1 END = d.los_rank
      GROUP BY l.segment_id
    ),
    segs AS (
      SELECT segment_id FROM speed
      UNION
      SELECT segment_id FROM declared
    )
    INSERT INTO ${tableRef}
      (segment_id, current_kph, free_flow_kph, speed_ratio, los, confidence, source_tier, contributing, is_estimated,
       observed_at, updated_at, native_field_sources, field_sources, field_contributors, field_lineage_complete, permission_licenses,
       speed_observed_at, speed_cohort_key, speed_reading_digest, speed_site_keys, speed_receipt_ids, speed_lineage_complete, speed_permission_licenses)
    SELECT
      segs.segment_id, sp.current_kph, sp.free_flow_kph, sp.speed_ratio,
      COALESCE(
        CASE d.los_rank WHEN 4 THEN 'blocked' WHEN 3 THEN 'stationary' WHEN 2 THEN 'queuing'
                        WHEN 1 THEN 'heavy' WHEN 0 THEN 'free_flow' ELSE NULL END,
        sp.speed_los
      ),
      CASE WHEN sp.segment_id IS NOT NULL THEN 'measured'
           WHEN d.segment_id IS NOT NULL THEN 'measured' END, COALESCE(sp.source_tier, d.source_tier),
      permissions.contributing,
      false, COALESCE(sp.observed_at, d.observed_at), ${nowIso},
      lineage.native_fields, conditions.flow_field_sources(lineage.fields), lineage.fields, lineage.completeness,
      permissions.licenses,
      sp.speed_observed_at, sp.speed_cohort_key, sp.speed_reading_digest, sp.speed_site_keys,
      sp.speed_receipt_ids, sp.speed_lineage_complete, sp.speed_permission_licenses
    FROM segs
    JOIN permissions ON permissions.segment_id = segs.segment_id
    LEFT JOIN speed sp ON sp.segment_id = segs.segment_id
    LEFT JOIN declared d ON d.segment_id = segs.segment_id
    LEFT JOIN declared_lineage ON declared_lineage.segment_id = segs.segment_id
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
    ON CONFLICT (segment_id) DO UPDATE SET
      current_kph=EXCLUDED.current_kph, free_flow_kph=EXCLUDED.free_flow_kph, speed_ratio=EXCLUDED.speed_ratio,
      los=EXCLUDED.los, confidence='measured', source_tier=EXCLUDED.source_tier, contributing=EXCLUDED.contributing,
      is_estimated=false, observed_at=EXCLUDED.observed_at, updated_at=EXCLUDED.updated_at,
      native_field_sources=EXCLUDED.native_field_sources, field_sources=EXCLUDED.field_sources,
      field_contributors=EXCLUDED.field_contributors, field_lineage_complete=EXCLUDED.field_lineage_complete,
      permission_licenses=EXCLUDED.permission_licenses,
      speed_observed_at=EXCLUDED.speed_observed_at, speed_cohort_key=EXCLUDED.speed_cohort_key,
      speed_reading_digest=EXCLUDED.speed_reading_digest, speed_site_keys=EXCLUDED.speed_site_keys,
      speed_receipt_ids=EXCLUDED.speed_receipt_ids, speed_lineage_complete=EXCLUDED.speed_lineage_complete,
      speed_permission_licenses=EXCLUDED.speed_permission_licenses
    RETURNING segment_id`;

  return rows.length;
}

/**
 * Reduces every unexpired `segment_observation` row per segment to measured
 * rows in both `segment_speed` (operator scope, all sources) and
 * `segment_speed_public` (public-eligible sources only, so a restricted
 * higher-tier winner never eclipses a public runner-up).
 *
 * Uses a column-level merge rather than a single-row winner: speed fields
 * (`current_kph`/`free_flow_kph`/`speed_ratio`) come from the best speed-bearing
 * observation (highest tier `authoritative > sensor > peer > crowd`, then
 * freshest), while `los` is overridden by a declared-LoS observation when one
 * covers the segment (worst-first across declared sites), else falls back to
 * the speed row's `los`. Estimated rows (written by `propagateSegmentSpeed`)
 * are left untouched (`DELETE ... WHERE is_estimated = false`).
 *
 * Deliberate consequence: a declared-only row (`is_estimated = false`, NULL
 * `current_kph`) blocks `propagateSegmentSpeed` from lending an adjacent
 * measured segment's speed onto it, so a segment with only a declared jam stays
 * coloured by that jam and does not route an inferred neighbor speed.
 */
export async function fuseSegmentSpeed(
  sql: FuseSql,
  now: () => string,
): Promise<FuseSegmentSpeedResult> {
  const nowIso = now();
  const measured = await fuseIntoTable(sql, "segment_speed", false, nowIso);
  const measuredPublic = await fuseIntoTable(sql, "segment_speed_public", true, nowIso);
  return { measured, measuredPublic };
}

export interface PropagateSegmentSpeedOptions {
  /** Endpoint-adjacency tolerance in meters for treating a neighbor as a continuation. Defaults to 50. */
  withinM?: number;
  /** Longest neighbor a single measured segment may lend its speed onto, in meters. Defaults to 3000. */
  maxNeighborM?: number;
}

export interface PropagateSegmentSpeedResult {
  /** Estimated `segment_speed` rows written this run. */
  estimated: number;
  /** Estimated `segment_speed_public` rows written this run. */
  estimatedPublic: number;
}

async function propagateTable(
  sql: FuseSql,
  target: "segment_speed" | "segment_speed_public",
  withinM: number,
  maxNeighborM: number,
  nowIso: string,
): Promise<number> {
  const tableRef =
    target === "segment_speed"
      ? sql`conditions.segment_speed`
      : sql`conditions.segment_speed_public`;
  await sql`DELETE FROM ${tableRef} WHERE is_estimated = true`;

  const rows = await sql`
    INSERT INTO ${tableRef}
      (segment_id, current_kph, free_flow_kph, speed_ratio, los, confidence, source_tier, contributing, is_estimated, observed_at, updated_at, native_field_sources, field_sources, field_contributors, field_lineage_complete, permission_licenses)
    SELECT DISTINCT ON (nb.segment_id)
      nb.segment_id, m.current_kph, nb.free_flow_kph,
      CASE WHEN nb.free_flow_kph > 0 THEN m.current_kph / nb.free_flow_kph END,
      CASE WHEN nb.free_flow_kph IS NULL OR nb.free_flow_kph <= 0 THEN 'unknown'
           WHEN m.current_kph / nb.free_flow_kph >= 0.85 THEN 'free_flow'
           WHEN m.current_kph / nb.free_flow_kph >= 0.5  THEN 'heavy'
           WHEN m.current_kph / nb.free_flow_kph >= 0.15 THEN 'queuing'
           ELSE 'stationary' END,
      'estimated', 'sensor', m.contributing, true, m.observed_at, ${nowIso},
      lineage.native_fields, conditions.flow_field_sources(lineage.fields), lineage.fields, lineage.completeness, m.permission_licenses
    FROM ${tableRef} m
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
    LEFT JOIN ${tableRef} ex ON ex.segment_id = nb.segment_id
    WHERE m.is_estimated = false AND ex.segment_id IS NULL AND m.current_kph IS NOT NULL
      AND least(bearing.d, 360 - bearing.d) <= 60
    ORDER BY nb.segment_id, ST_Distance(nb.geom::geography, ms.geom::geography)
    ON CONFLICT (segment_id) DO NOTHING
    RETURNING segment_id`;

  return rows.length;
}

/**
 * Fills same-`ref`/`highway` gap segments one hop out from a measured
 * neighbor, run AFTER `fuseSegmentSpeed`, independently on `segment_speed` and
 * `segment_speed_public`. A measured segment lends its absolute `current_kph`
 * onward; the ratio and LOS are recomputed against the *target's own*
 * `free_flow_kph`, not the source's. Every estimated row is deleted and
 * rewritten from scratch each sweep — `ON CONFLICT DO NOTHING` alone would let
 * a stale estimate outlive the measurement that produced it, since nothing else
 * would ever refresh or clear that row. A neighbor only qualifies as a
 * continuation when its start touches the measured segment's end (or vice
 * versa) via `ST_DWithin` on the endpoints specifically — checking the whole
 * geometries would also reach the opposite carriageway of a divided highway,
 * which sits a lane-width away under the same `ref`+`highway`. An
 * endpoint-adjacent neighbor whose overall bearing runs opposite (within a
 * 360°-wraparound-aware 60°) is rejected too, since a junction can still let
 * the opposite-direction segment (or the reversed twin of the same
 * bidirectional way) share an endpoint. Neighbors longer than `maxNeighborM`
 * are excluded so one sensor reading is never stretched across a long,
 * likely-heterogeneous stretch of road. A segment that already has any row in
 * the target table — measured, declared-LOS-only, or estimated — is left alone;
 * measured and declared-only rows always win over inferred neighbor speeds.
 *
 * Runs its DELETE and INSERT directly against whatever `sql` it is given,
 * rather than wrapping them in an internal `sql.begin` — when called from
 * `refreshSegmentSpeed` that `sql` is already an open transaction
 * (`postgres.TransactionSql`), which exposes `savepoint`, not `begin`.
 */
export async function propagateSegmentSpeed(
  sql: FuseSql,
  now: () => string,
  opts?: PropagateSegmentSpeedOptions,
): Promise<PropagateSegmentSpeedResult> {
  const withinM = opts?.withinM ?? 50;
  const maxNeighborM = opts?.maxNeighborM ?? 3000;
  const nowIso = now();

  const estimated = await propagateTable(sql, "segment_speed", withinM, maxNeighborM, nowIso);
  const estimatedPublic = await propagateTable(
    sql,
    "segment_speed_public",
    withinM,
    maxNeighborM,
    nowIso,
  );

  return { estimated, estimatedPublic };
}

export interface RefreshSegmentSpeedResult {
  /** True when write -> fuse -> propagate all succeeded. */
  ok: boolean;
  /** `segment_observation` rows written by writeSensorObservations. */
  written: number;
  /** Measured `segment_speed` rows written by fuseSegmentSpeed. */
  measured: number;
  /** Estimated `segment_speed` rows written by propagateSegmentSpeed. */
  estimated: number;
  /** Timestamp used for this refresh sweep. */
  asOf: string;
}

/**
 * The scheduled entry point for the whole segment-speed surface: write fresh
 * sensor observations, then run fuse and propagate together inside one
 * transaction (populating both `segment_speed` and `segment_speed_public`).
 * `fuseSegmentSpeed` and `propagateSegmentSpeed` each start with a DELETE
 * before their INSERT/SELECT, so without one enclosing transaction here a tile
 * or HTTP request landing between one stage's DELETE and its matching INSERT
 * would see a momentarily empty speed table. The whole sequence is one
 * try/catch — a failure anywhere (a bad feed row, a transient DB error) is
 * logged and yields all-zero counts for that cycle rather than throwing, so one
 * bad sweep can never take the scheduler process down with it.
 */
export async function refreshSegmentSpeed(
  sql: Sql,
  now: () => string,
): Promise<RefreshSegmentSpeedResult> {
  const asOf = now();
  try {
    const { written } = await writeSensorObservations(sql, () => asOf);
    const { measured, estimated } = await sql.begin(async (tx) => {
      const fused = await fuseSegmentSpeed(tx, () => asOf);
      const propagated = await propagateSegmentSpeed(tx, () => asOf);
      return { measured: fused.measured, estimated: propagated.estimated };
    });
    console.info(
      `[ingest] segment-speed refresh: written ${written}, measured ${measured}, estimated ${estimated}`,
    );
    return { ok: true, written, measured, estimated, asOf };
  } catch (err) {
    console.error("[ingest] segment-speed refresh failed:", err);
    return { ok: false, written: 0, measured: 0, estimated: 0, asOf };
  }
}
