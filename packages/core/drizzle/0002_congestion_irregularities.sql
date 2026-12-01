CREATE TABLE "conditions"."segment_adjacency" (
	"from_segment_id" text NOT NULL,
	"to_segment_id" text NOT NULL,
	"is_link_transition" boolean DEFAULT false NOT NULL,
	"bearing_delta_deg" double precision NOT NULL,
	"same_ref" boolean DEFAULT false NOT NULL,
	"same_highway" boolean DEFAULT false NOT NULL,
	CONSTRAINT "segment_adjacency_pkey" PRIMARY KEY("from_segment_id","to_segment_id")
);
--> statement-breakpoint
CREATE TABLE "conditions"."segment_anomaly" (
	"segment_id" text NOT NULL,
	"scope" text NOT NULL,
	"typical_kph" double precision,
	"typical_p25_kph" double precision,
	"typical_ratio" double precision,
	"projected_delay_sec" double precision,
	"delay_rate_sec_per_km" double precision,
	"holiday_adjusted" boolean DEFAULT false NOT NULL,
	"congestion_trend" text,
	"irregularity_level" text,
	"irregularity_cause" text,
	"irregularity_since" timestamp with time zone,
	"corridor_id" text,
	"closure_witness" jsonb,
	"evaluated_speed_digest" text,
	"evaluated_speed_at" timestamp with time zone,
	"cause_valid_until" timestamp with time zone,
	"valid_until" timestamp with time zone NOT NULL,
	"typical_contributing" text[],
	"typical_lineage_complete" boolean DEFAULT false NOT NULL,
	"typical_permission_licenses" text[],
	"trend_contributing" text[],
	"trend_lineage_complete" boolean DEFAULT false NOT NULL,
	"trend_permission_licenses" text[],
	"cause_contributing" text[],
	"cause_lineage_complete" boolean DEFAULT false NOT NULL,
	"cause_permission_licenses" text[],
	"field_sources" jsonb,
	"field_contributors" jsonb,
	"field_lineage_complete" jsonb,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "segment_anomaly_pkey" PRIMARY KEY("segment_id","scope"),
	CONSTRAINT "segment_anomaly_scope_check" CHECK ("scope" IN ('public', 'operator')),
	CONSTRAINT "segment_anomaly_congestion_trend_check" CHECK ("congestion_trend" IN ('improving', 'constant', 'worsening')),
	CONSTRAINT "segment_anomaly_irregularity_level_check" CHECK ("irregularity_level" IN ('minor', 'moderate', 'major', 'severe')),
	CONSTRAINT "segment_anomaly_irregularity_cause_check" CHECK ("irregularity_cause" IN ('closure_associated', 'unattributed'))
);
--> statement-breakpoint
CREATE TABLE "conditions"."segment_anomaly_state" (
	"segment_id" text NOT NULL,
	"scope" text NOT NULL,
	"cohort_key" text NOT NULL,
	"samples" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"state" text NOT NULL,
	"pending_count" smallint DEFAULT 0 NOT NULL,
	"first_qualifying_at" timestamp with time zone,
	"irregularity_since" timestamp with time zone,
	"last_trend" text,
	"last_speed_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "segment_anomaly_state_pkey" PRIMARY KEY("segment_id","scope"),
	CONSTRAINT "segment_anomaly_state_scope_check" CHECK ("scope" IN ('public', 'operator')),
	CONSTRAINT "segment_anomaly_state_state_check" CHECK ("state" IN ('normal', 'pending', 'active')),
	CONSTRAINT "segment_anomaly_state_last_trend_check" CHECK ("last_trend" IN ('improving', 'constant', 'worsening'))
);
--> statement-breakpoint
CREATE TABLE "conditions"."segment_corridor_anomaly" (
	"corridor_id" text NOT NULL,
	"scope" text NOT NULL,
	"head_segment_id" text NOT NULL,
	"segment_ids" text[] NOT NULL,
	"active_segment_ids" text[] NOT NULL,
	"segment_count" integer NOT NULL,
	"geom" geometry(Geometry, 4326) NOT NULL,
	"highway" text NOT NULL,
	"ref" text,
	"road_class_tier" text NOT NULL,
	"length_m" double precision NOT NULL,
	"current_kph" double precision NOT NULL,
	"typical_kph" double precision NOT NULL,
	"typical_ratio" double precision NOT NULL,
	"projected_delay_sec" double precision NOT NULL,
	"delay_rate_sec_per_km" double precision NOT NULL,
	"congestion_trend" text,
	"irregularity_level" text NOT NULL,
	"irregularity_cause" text NOT NULL,
	"holiday_adjusted" boolean DEFAULT false NOT NULL,
	"detected_at" timestamp with time zone NOT NULL,
	"cause_valid_until" timestamp with time zone,
	"valid_until" timestamp with time zone NOT NULL,
	"contributing" text[] DEFAULT '{}'::text[] NOT NULL,
	"lineage_complete" boolean DEFAULT false NOT NULL,
	"permission_licenses" text[],
	"trend_contributing" text[],
	"trend_lineage_complete" boolean DEFAULT false NOT NULL,
	"trend_permission_licenses" text[],
	"cause_contributing" text[],
	"cause_lineage_complete" boolean DEFAULT false NOT NULL,
	"cause_permission_licenses" text[],
	"field_sources" jsonb,
	"field_contributors" jsonb,
	"field_lineage_complete" jsonb,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "segment_corridor_anomaly_pkey" PRIMARY KEY("corridor_id","scope"),
	CONSTRAINT "segment_corridor_anomaly_scope_check" CHECK ("scope" IN ('public', 'operator')),
	CONSTRAINT "segment_corridor_anomaly_road_class_tier_check" CHECK ("road_class_tier" IN ('highway', 'highway_link', 'urban')),
	CONSTRAINT "segment_corridor_anomaly_congestion_trend_check" CHECK ("congestion_trend" IN ('improving', 'constant', 'worsening', 'mixed')),
	CONSTRAINT "segment_corridor_anomaly_irregularity_level_check" CHECK ("irregularity_level" IN ('minor', 'moderate', 'major', 'severe')),
	CONSTRAINT "segment_corridor_anomaly_irregularity_cause_check" CHECK ("irregularity_cause" IN ('closure_associated', 'unattributed'))
);
--> statement-breakpoint
CREATE TABLE "conditions"."segment_speed_public" (
	"segment_id" text PRIMARY KEY NOT NULL,
	"current_kph" double precision,
	"free_flow_kph" double precision,
	"speed_ratio" double precision,
	"los" text NOT NULL,
	"confidence" text NOT NULL,
	"source_tier" text,
	"contributing" text[],
	"is_estimated" boolean DEFAULT false NOT NULL,
	"native_field_sources" jsonb,
	"field_sources" jsonb,
	"field_contributors" jsonb,
	"field_lineage_complete" jsonb,
	"permission_licenses" text[],
	"speed_observed_at" timestamp with time zone,
	"speed_cohort_key" text,
	"speed_reading_digest" text,
	"speed_site_keys" text[],
	"speed_receipt_ids" text[],
	"speed_lineage_complete" boolean,
	"speed_permission_licenses" text[],
	"observed_at" timestamp with time zone,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "segment_speed_public_los_check" CHECK ("los" IN ('free_flow', 'heavy', 'queuing', 'stationary', 'blocked', 'unknown')),
	CONSTRAINT "segment_speed_public_confidence_check" CHECK ("confidence" IN ('measured', 'estimated'))
);
--> statement-breakpoint
CREATE TABLE "conditions"."sensor_typical_baseline" (
	"subject_key" text NOT NULL,
	"dow" smallint NOT NULL,
	"tod_hour" smallint NOT NULL,
	"source" text NOT NULL,
	"speed_p50_kph" double precision NOT NULL,
	"speed_p25_kph" double precision NOT NULL,
	"day_count" integer NOT NULL,
	"sample_count" integer NOT NULL,
	"holiday_fingerprint" text NOT NULL,
	"contributing" text[] DEFAULT '{}'::text[] NOT NULL,
	"contributor_receipt_ids" text[],
	"lineage_complete" boolean DEFAULT false NOT NULL,
	"permission_licenses" text[],
	"computed_at" timestamp with time zone NOT NULL,
	CONSTRAINT "sensor_typical_baseline_pkey" PRIMARY KEY("subject_key","dow","tod_hour"),
	CONSTRAINT "sensor_typical_baseline_dow_check" CHECK ("conditions"."sensor_typical_baseline"."dow" >= 0 AND "conditions"."sensor_typical_baseline"."dow" <= 6),
	CONSTRAINT "sensor_typical_baseline_tod_hour_check" CHECK ("conditions"."sensor_typical_baseline"."tod_hour" >= 0 AND "conditions"."sensor_typical_baseline"."tod_hour" <= 23)
);
--> statement-breakpoint
ALTER TABLE "conditions"."road_segment" ADD COLUMN "oneway" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "conditions"."road_segment" ADD COLUMN "start_key" text;--> statement-breakpoint
ALTER TABLE "conditions"."road_segment" ADD COLUMN "end_key" text;--> statement-breakpoint
ALTER TABLE "conditions"."road_segment" ADD COLUMN "start_bearing_deg" double precision;--> statement-breakpoint
ALTER TABLE "conditions"."road_segment" ADD COLUMN "end_bearing_deg" double precision;--> statement-breakpoint
ALTER TABLE "conditions"."road_segment" ADD COLUMN "ref_tokens" text[];--> statement-breakpoint
ALTER TABLE "conditions"."segment_observation" ADD COLUMN "speed_observed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "conditions"."segment_observation" ADD COLUMN "speed_cohort_key" text;--> statement-breakpoint
ALTER TABLE "conditions"."segment_observation" ADD COLUMN "speed_reading_digest" text;--> statement-breakpoint
ALTER TABLE "conditions"."segment_observation" ADD COLUMN "speed_site_keys" text[];--> statement-breakpoint
ALTER TABLE "conditions"."segment_observation" ADD COLUMN "speed_receipt_ids" text[];--> statement-breakpoint
ALTER TABLE "conditions"."segment_observation" ADD COLUMN "speed_lineage_complete" boolean;--> statement-breakpoint
ALTER TABLE "conditions"."segment_observation" ADD COLUMN "speed_permission_licenses" text[];--> statement-breakpoint
ALTER TABLE "conditions"."segment_speed" ADD COLUMN "speed_observed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "conditions"."segment_speed" ADD COLUMN "speed_cohort_key" text;--> statement-breakpoint
ALTER TABLE "conditions"."segment_speed" ADD COLUMN "speed_reading_digest" text;--> statement-breakpoint
ALTER TABLE "conditions"."segment_speed" ADD COLUMN "speed_site_keys" text[];--> statement-breakpoint
ALTER TABLE "conditions"."segment_speed" ADD COLUMN "speed_receipt_ids" text[];--> statement-breakpoint
ALTER TABLE "conditions"."segment_speed" ADD COLUMN "speed_lineage_complete" boolean;--> statement-breakpoint
ALTER TABLE "conditions"."segment_speed" ADD COLUMN "speed_permission_licenses" text[];--> statement-breakpoint
CREATE INDEX "segment_adjacency_to_segment_id_idx" ON "conditions"."segment_adjacency" USING btree ("to_segment_id");--> statement-breakpoint
CREATE INDEX "segment_anomaly_scope_irregularity_level_idx" ON "conditions"."segment_anomaly" USING btree ("scope","irregularity_level");--> statement-breakpoint
CREATE INDEX "segment_anomaly_corridor_id_idx" ON "conditions"."segment_anomaly" USING btree ("corridor_id");--> statement-breakpoint
CREATE INDEX "segment_anomaly_state_updated_at_idx" ON "conditions"."segment_anomaly_state" USING btree ("updated_at");--> statement-breakpoint
CREATE INDEX "segment_corridor_anomaly_geom_idx" ON "conditions"."segment_corridor_anomaly" USING gist ("geom");--> statement-breakpoint
CREATE INDEX "segment_corridor_anomaly_scope_irregularity_level_idx" ON "conditions"."segment_corridor_anomaly" USING btree ("scope","irregularity_level");--> statement-breakpoint
CREATE INDEX "sensor_typical_baseline_source_idx" ON "conditions"."sensor_typical_baseline" USING btree ("source");--> statement-breakpoint
CREATE INDEX "road_segment_start_key_idx" ON "conditions"."road_segment" USING btree ("start_key");--> statement-breakpoint
CREATE INDEX "road_segment_end_key_idx" ON "conditions"."road_segment" USING btree ("end_key");
--> statement-breakpoint
-- Custom database objects
-- Normalize OSM route refs (`A 9; E 45`) into sorted uppercase whitespace-free
-- tokens (`{'A9','E45'}`), matching sensor-match.ts ref semantics for corridor
-- continuity checks.
CREATE OR REPLACE FUNCTION conditions.ref_tokens(raw text)
RETURNS text[] LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT NULLIF(
    ARRAY(
      SELECT DISTINCT tok
      FROM unnest(string_to_array(COALESCE(raw, ''), ';')) AS part(v),
           LATERAL (SELECT upper(regexp_replace(part.v, '\s+', '', 'g')) AS tok) t
      WHERE tok <> ''
      ORDER BY tok
    ),
    '{}'::text[]
  );
$$;
--> statement-breakpoint
-- Shared fail-closed public speed predicate used by MVT and HTTP readers:
-- requires non-empty contributing sources, every captured permission licence in
-- public_license_policy, and every contributing source present in
-- conditions.source, unrestricted, and under a public licence.
CREATE OR REPLACE FUNCTION conditions.flow_speed_public(
  contributing text[],
  permission_licenses text[]
)
RETURNS boolean LANGUAGE sql STABLE PARALLEL SAFE AS $$
  SELECT contributing IS NOT NULL
    AND cardinality(contributing) > 0
    AND conditions.flow_public_licenses(permission_licenses)
    AND NOT EXISTS (
      SELECT 1
      FROM unnest(contributing) AS c(source_id)
      LEFT JOIN conditions.source src ON src.id = c.source_id
      WHERE src.id IS NULL
         OR src.restricted IS TRUE
         OR src.license IS NULL
         OR NOT EXISTS (
           SELECT 1 FROM conditions.public_license_policy p WHERE p.license = src.license
         )
    );
$$;
--> statement-breakpoint
-- Read-time public rights predicate for derived flow surfaces (typical speed,
-- trends, irregularities, corridors): complete lineage plus flow_speed_public.
CREATE OR REPLACE FUNCTION conditions.flow_evidence_public(
  contributing text[],
  lineage_complete boolean,
  permission_licenses text[]
)
RETURNS boolean LANGUAGE sql STABLE PARALLEL SAFE AS $$
  SELECT lineage_complete IS TRUE
    AND conditions.flow_speed_public(contributing, permission_licenses);
$$;
--> statement-breakpoint
-- Narrow SECURITY DEFINER projection for public fused speeds so
-- openmapx_tiles_owner never holds direct SELECT on segment_speed or
-- segment_speed_public (revoked rows stay unreadable even to the tile role).
CREATE OR REPLACE FUNCTION conditions.segment_flow_public_speeds(p_segment_ids text[])
RETURNS TABLE (
  segment_id text,
  speed_ratio double precision,
  los text,
  confidence text,
  current_kph double precision,
  free_flow_kph double precision,
  speed_reading_digest text,
  speed_observed_at timestamp with time zone,
  field_sources jsonb,
  field_contributors jsonb,
  field_lineage_complete jsonb
)
LANGUAGE sql STABLE STRICT PARALLEL SAFE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp AS $$
  SELECT
    sp.segment_id,
    sp.speed_ratio,
    sp.los,
    sp.confidence,
    sp.current_kph,
    sp.free_flow_kph,
    sp.speed_reading_digest,
    sp.speed_observed_at,
    sp.field_sources,
    sp.field_contributors,
    sp.field_lineage_complete
  FROM conditions.segment_speed_public sp
  WHERE sp.segment_id = ANY(p_segment_ids)
    AND conditions.flow_speed_public(sp.contributing, sp.permission_licenses);
$$;
--> statement-breakpoint
REVOKE EXECUTE ON FUNCTION "conditions".segment_flow_public_speeds(text[]) FROM PUBLIC;
--> statement-breakpoint
-- Narrow SECURITY DEFINER projection for conditions.segment_flow so
-- openmapx_tiles_owner never needs SELECT on conditions.segment_anomaly or
-- conditions.segment_corridor_anomaly. Masks each field group independently at
-- read time, gates corridor_id on the corridor's own current evidence/expiry,
-- enforces separate cause_valid_until, and returns evaluated speed identity so
-- segment_flow fences anomalies against replaced speed readings.
CREATE OR REPLACE FUNCTION conditions.segment_flow_public_anomalies(p_segment_ids text[])
RETURNS TABLE (
  segment_id text,
  evaluated_speed_digest text,
  evaluated_speed_at timestamp with time zone,
  typical_kph double precision,
  typical_ratio double precision,
  projected_delay_sec double precision,
  delay_rate_sec_per_km double precision,
  holiday_adjusted boolean,
  congestion_trend text,
  irregularity_level text,
  irregularity_cause text,
  irregularity_since timestamp with time zone,
  corridor_id text,
  field_sources jsonb,
  field_contributors jsonb,
  field_lineage_complete jsonb
)
LANGUAGE sql STABLE STRICT PARALLEL SAFE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp AS $$
  SELECT
    a.segment_id,
    a.evaluated_speed_digest,
    a.evaluated_speed_at,
    CASE WHEN g.typical_ok THEN a.typical_kph END AS typical_kph,
    CASE WHEN g.typical_ok THEN a.typical_ratio END AS typical_ratio,
    CASE WHEN g.typical_ok THEN a.projected_delay_sec END AS projected_delay_sec,
    CASE WHEN g.typical_ok THEN a.delay_rate_sec_per_km END AS delay_rate_sec_per_km,
    CASE WHEN g.typical_ok THEN a.holiday_adjusted END AS holiday_adjusted,
    CASE WHEN g.trend_ok THEN a.congestion_trend END AS congestion_trend,
    CASE WHEN g.typical_ok THEN a.irregularity_level END AS irregularity_level,
    CASE WHEN g.cause_ok THEN a.irregularity_cause END AS irregularity_cause,
    CASE WHEN g.typical_ok THEN a.irregularity_since END AS irregularity_since,
    CASE WHEN g.typical_ok AND c.corridor_id IS NOT NULL THEN c.corridor_id END AS corridor_id,
    pg_catalog.jsonb_strip_nulls(pg_catalog.jsonb_build_object(
      'typical', CASE WHEN g.typical_ok THEN a.field_sources -> 'typical' END,
      'anomaly', CASE WHEN g.typical_ok THEN a.field_sources -> 'anomaly' END,
      'trend', CASE WHEN g.trend_ok THEN a.field_sources -> 'trend' END,
      'cause', CASE WHEN g.cause_ok THEN a.field_sources -> 'cause' END
    )) AS field_sources,
    pg_catalog.jsonb_strip_nulls(pg_catalog.jsonb_build_object(
      'typical', CASE WHEN g.typical_ok THEN a.field_contributors -> 'typical' END,
      'anomaly', CASE WHEN g.typical_ok THEN a.field_contributors -> 'anomaly' END,
      'trend', CASE WHEN g.trend_ok THEN a.field_contributors -> 'trend' END,
      'cause', CASE WHEN g.cause_ok THEN a.field_contributors -> 'cause' END
    )) AS field_contributors,
    pg_catalog.jsonb_strip_nulls(pg_catalog.jsonb_build_object(
      'typical', CASE WHEN g.typical_ok THEN a.field_lineage_complete -> 'typical' END,
      'anomaly', CASE WHEN g.typical_ok THEN a.field_lineage_complete -> 'anomaly' END,
      'trend', CASE WHEN g.trend_ok THEN a.field_lineage_complete -> 'trend' END,
      'cause', CASE WHEN g.cause_ok THEN a.field_lineage_complete -> 'cause' END
    )) AS field_lineage_complete
  FROM conditions.segment_anomaly a
  LEFT JOIN conditions.segment_corridor_anomaly c
    ON c.corridor_id = a.corridor_id
   AND c.scope = 'public'
   AND c.valid_until > pg_catalog.now()
   AND conditions.flow_evidence_public(c.contributing, c.lineage_complete, c.permission_licenses)
   AND NOT EXISTS (
     SELECT 1
     FROM pg_catalog.unnest(c.active_segment_ids) AS cid
     LEFT JOIN conditions.segment_speed_public csp
       ON csp.segment_id = cid
      AND conditions.flow_speed_public(csp.contributing, csp.permission_licenses)
     LEFT JOIN conditions.segment_anomaly ca
       ON ca.segment_id = cid
      AND ca.scope = 'public'
      AND ca.valid_until > pg_catalog.now()
     WHERE csp.segment_id IS NULL
        OR csp.is_estimated IS TRUE
        OR ca.segment_id IS NULL
        OR (
          ca.evaluated_speed_digest IS NOT NULL
          AND (
            csp.speed_reading_digest IS DISTINCT FROM ca.evaluated_speed_digest
            OR pg_catalog.date_trunc('milliseconds', csp.speed_observed_at)
              IS DISTINCT FROM pg_catalog.date_trunc('milliseconds', ca.evaluated_speed_at)
          )
        )
   )
  CROSS JOIN LATERAL (
    SELECT
      conditions.flow_evidence_public(
        a.typical_contributing,
        a.typical_lineage_complete,
        a.typical_permission_licenses
      ) AS typical_ok,
      conditions.flow_evidence_public(
        a.trend_contributing,
        a.trend_lineage_complete,
        a.trend_permission_licenses
      ) AS trend_ok,
      conditions.flow_evidence_public(
        a.typical_contributing,
        a.typical_lineage_complete,
        a.typical_permission_licenses
      )
      AND (a.cause_valid_until IS NULL OR a.cause_valid_until > pg_catalog.now())
      AND conditions.flow_evidence_public(
        a.cause_contributing,
        a.cause_lineage_complete,
        a.cause_permission_licenses
      ) AS cause_ok
  ) g
  WHERE a.scope = 'public'
    AND a.segment_id = ANY(p_segment_ids)
    AND a.valid_until > pg_catalog.now()
    AND (g.typical_ok OR g.trend_ok);
$$;
--> statement-breakpoint
REVOKE EXECUTE ON FUNCTION "conditions".segment_flow_public_anomalies(text[]) FROM PUBLIC;
--> statement-breakpoint
-- The traffic-flow vector tile OpenMapX serves through Martin; its signature
-- is the contract. Public live speeds and anomalies both come through narrowed
-- SECURITY DEFINER projections fenced to the matching speed snapshot.
CREATE OR REPLACE FUNCTION conditions.segment_flow(z integer, x integer, y integer, query_params json)
RETURNS bytea AS $$
DECLARE bounds geometry := ST_TileEnvelope(z, x, y); mvt bytea;
BEGIN
  WITH tile_roads AS (
    SELECT s.segment_id, s.dir, s.highway, s.geom
    FROM conditions.road_segment s
    WHERE s.min_zoom <= z AND s.geom && ST_Transform(bounds, 4326)
  ),
  tile_ids AS (
    SELECT ARRAY(SELECT tr.segment_id FROM tile_roads tr) AS ids
  ),
  tile_speeds AS (
    SELECT sp.*
    FROM tile_ids ti,
         LATERAL conditions.segment_flow_public_speeds(ti.ids) sp
  ),
  tile_anomalies AS (
    SELECT a.*
    FROM tile_ids ti,
         LATERAL conditions.segment_flow_public_anomalies(ti.ids) a
  )
  SELECT ST_AsMVT(t, 'segment_flow', 4096, 'geom') INTO mvt FROM (
    SELECT s.segment_id, s.dir, s.highway,
      sp.speed_ratio, sp.los, sp.confidence, sp.current_kph, sp.free_flow_kph,
      CASE WHEN a.segment_id IS NOT NULL THEN a.typical_kph END AS typical_kph,
      CASE WHEN a.segment_id IS NOT NULL THEN a.typical_ratio END AS typical_ratio,
      CASE WHEN a.segment_id IS NOT NULL THEN a.projected_delay_sec END AS projected_delay_sec,
      CASE WHEN a.segment_id IS NOT NULL THEN a.delay_rate_sec_per_km END AS delay_rate_sec_per_km,
      CASE WHEN a.segment_id IS NOT NULL THEN a.holiday_adjusted END AS holiday_adjusted,
      CASE WHEN a.segment_id IS NOT NULL THEN a.congestion_trend END AS congestion_trend,
      CASE WHEN a.segment_id IS NOT NULL THEN a.irregularity_level END AS irregularity_level,
      CASE WHEN a.segment_id IS NOT NULL THEN a.irregularity_cause END AS irregularity_cause,
      CASE WHEN a.segment_id IS NOT NULL THEN a.irregularity_since END AS irregularity_since,
      CASE WHEN a.segment_id IS NOT NULL THEN a.corridor_id END AS corridor_id,
      1 AS lineage_version,
      (
        COALESCE(sp.field_sources, jsonb_build_object('geometry', jsonb_build_array('openstreetmap')))
        || CASE WHEN a.segment_id IS NOT NULL AND a.field_sources IS NOT NULL THEN a.field_sources ELSE '{}'::jsonb END
      )::text AS field_sources,
      (
        COALESCE(sp.field_contributors, jsonb_build_object('geometry', conditions.flow_osm_credit()))
        || CASE WHEN a.segment_id IS NOT NULL AND a.field_contributors IS NOT NULL THEN a.field_contributors ELSE '{}'::jsonb END
      )::text AS field_contributors,
      (
        COALESCE(sp.field_lineage_complete, jsonb_build_object('geometry',true,'speed',sp.current_kph IS NULL,'freeFlow',sp.free_flow_kph IS NULL,'ratio',sp.speed_ratio IS NULL,'los',sp.los IS NULL,'confidence',sp.confidence IS NULL))
        || CASE WHEN a.segment_id IS NOT NULL AND a.field_lineage_complete IS NOT NULL THEN a.field_lineage_complete ELSE '{}'::jsonb END
      )::text AS field_lineage_complete,
      ST_AsMVTGeom(ST_Transform(s.geom, 3857), bounds, 4096, 64, true) AS geom
    FROM tile_roads s
    LEFT JOIN tile_speeds sp ON sp.segment_id = s.segment_id
    LEFT JOIN tile_anomalies a
      ON a.segment_id = s.segment_id
     AND sp.segment_id IS NOT NULL
     AND (
       a.evaluated_speed_digest IS NULL
       OR (
         sp.speed_reading_digest = a.evaluated_speed_digest
         AND pg_catalog.date_trunc('milliseconds', sp.speed_observed_at)
           = pg_catalog.date_trunc('milliseconds', a.evaluated_speed_at)
       )
     )
  ) t WHERE t.geom IS NOT NULL;
  RETURN COALESCE(mvt, ''::bytea);
END;
$$ LANGUAGE plpgsql STABLE STRICT PARALLEL SAFE;
--> statement-breakpoint
-- Update consumer role grants so openmapx_tiles_owner reads only filtered
-- SECURITY DEFINER projections for speeds and anomalies, with no direct SELECT
-- on segment_speed, segment_speed_public, segment_anomaly, segment_anomaly_state,
-- segment_corridor_anomaly, or contributor_receipt.
CREATE OR REPLACE FUNCTION "conditions".grant_consumer_roles() RETURNS void LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname = 'openmapx_tiles_owner') THEN
    GRANT USAGE ON SCHEMA "conditions" TO openmapx_tiles_owner;
    REVOKE SELECT ON "conditions"."segment_speed" FROM openmapx_tiles_owner;
    REVOKE SELECT ON "conditions"."segment_speed_public" FROM openmapx_tiles_owner;
    GRANT SELECT ON "conditions"."road_segment", "conditions"."source",
      "conditions"."public_license_policy" TO openmapx_tiles_owner;
    GRANT EXECUTE ON FUNCTION "conditions".segment_flow(integer, integer, integer, json),
      "conditions".flow_public_licenses(text[]), "conditions".flow_osm_credit(),
      "conditions".flow_speed_public(text[], text[]),
      "conditions".flow_evidence_public(text[], boolean, text[]),
      "conditions".segment_flow_public_speeds(text[]),
      "conditions".segment_flow_public_anomalies(text[])
      TO openmapx_tiles_owner;
  END IF;
  IF EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname = 'openconditions_contributions') THEN
    GRANT USAGE ON SCHEMA "conditions" TO openconditions_contributions;
    GRANT SELECT ON "conditions"."__drizzle_migrations", "conditions"."source",
      "conditions"."feature", "conditions"."feature_component", "conditions"."offer",
      "conditions"."feature_canonical", "conditions"."observation",
      "conditions"."observation_rollup_progress", "conditions"."source_status",
      "conditions"."source_poll_attempt", "conditions"."federation_subscription",
      "conditions"."secrets_key_check", "conditions"."instance_identity"
      TO openconditions_contributions;
    GRANT INSERT ON "conditions"."situation_revision" TO openconditions_contributions;
    GRANT SELECT, INSERT ON "conditions"."issuer_key", "conditions"."spent_token",
      "conditions"."report_evidence", "conditions"."sub_claim", "conditions"."contributor_receipt",
      "conditions"."federation_outbox" TO openconditions_contributions;
    GRANT SELECT, DELETE ON "conditions"."record_relation" TO openconditions_contributions;
    GRANT SELECT, INSERT, DELETE ON "conditions"."report_refusal", "conditions"."situation_effect"
      TO openconditions_contributions;
    GRANT SELECT, INSERT, UPDATE ON "conditions"."reporter", "conditions"."token_quota",
      "conditions"."situation", "conditions"."binding_queue" TO openconditions_contributions;
    GRANT SELECT, INSERT, UPDATE, DELETE ON "conditions"."block_list",
      "conditions"."observation_latest" TO openconditions_contributions;
  END IF;
END;
$$;
--> statement-breakpoint
DO $$
BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'openmapx_tiles_owner') THEN
    REVOKE SELECT ON "conditions"."segment_speed" FROM openmapx_tiles_owner;
    REVOKE SELECT ON "conditions"."segment_speed_public" FROM openmapx_tiles_owner;
    GRANT EXECUTE ON FUNCTION "conditions".flow_speed_public(text[], text[]),
      "conditions".flow_evidence_public(text[], boolean, text[]),
      "conditions".segment_flow_public_speeds(text[]),
      "conditions".segment_flow_public_anomalies(text[]) TO openmapx_tiles_owner;
  END IF;
END;
$$;
