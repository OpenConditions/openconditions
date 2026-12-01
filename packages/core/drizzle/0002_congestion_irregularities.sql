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