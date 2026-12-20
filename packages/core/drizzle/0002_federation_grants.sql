-- Grants the roles of OpenMapX's traffic tile, contributions and federation
-- exactly what they use, each only if it exists. The ingest service calls it
-- after every migrate, so a role created later gets its grants at the next
-- start. It runs with its caller's rights: only the owner of these objects
-- (or a superuser) can grant on them, and no other role may call it.
CREATE OR REPLACE FUNCTION "conditions".grant_consumer_roles() RETURNS void LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  -- OpenMapX's traffic tile runs as openmapx_tiles_owner, a role OpenMapX
  -- creates that cannot log in. It reads exactly what conditions.segment_flow
  -- reads, so credentials, crowd data and everything else stay unreadable to
  -- it.
  IF EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname = 'openmapx_tiles_owner') THEN
    GRANT USAGE ON SCHEMA "conditions" TO openmapx_tiles_owner;
    GRANT SELECT ON "conditions"."road_segment", "conditions"."segment_speed",
      "conditions"."source", "conditions"."public_license_policy" TO openmapx_tiles_owner;
    GRANT EXECUTE ON FUNCTION "conditions".segment_flow(integer, integer, integer, json),
      "conditions".flow_public_licenses(text[]), "conditions".flow_osm_credit()
      TO openmapx_tiles_owner;
  END IF;
  -- The contributions service's own role gets what its queries use. It reads
  -- the migration history to wait for the schema version, and the stored
  -- codes, the secrets key check and the sealed instance id at start. It
  -- keeps the crowd's reporters, block list, reports, votes and evidence,
  -- the issuer's keys and the tokens it issues and redeems. A report lands
  -- as a situation, with its
  -- effects, revision and graph binding, or as a latest reading of a feed's
  -- feature; its evidence refreshes the fused readings, and a cross-check
  -- reads the feeds' readings and their history. Its writes to situations and
  -- latest readings also run the federation capture triggers, which read the
  -- subscriptions and journal into the outbox. Crowd readings keep no history
  -- (every crowd-reported property keeps its latest reading only), and crowd
  -- records carry no relations. The ids of the rows it inserts are identity
  -- columns, whose defaults need no grant on their sequences.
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
  IF EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname = 'openconditions_federation') THEN
    GRANT USAGE ON SCHEMA conditions TO openconditions_federation;
    -- The schema wait sees the version only once all these grants commit.
    GRANT SELECT ON conditions.__drizzle_migrations, conditions.instance_identity,
      conditions.secrets_key_check, conditions.archive_file, conditions.source,
      conditions.source_status, conditions.source_poll_attempt, conditions.observation_rollup_progress
      TO openconditions_federation;
    -- Starting a new epoch carries pending deletions across an outbox truncate.
    GRANT SELECT, INSERT, DELETE, TRUNCATE ON conditions.federation_outbox TO openconditions_federation;
    GRANT SELECT, INSERT, UPDATE, DELETE ON conditions.federation_journal,
      conditions.federation_subscription, conditions.federation_blocklist TO openconditions_federation;
    GRANT SELECT, INSERT, UPDATE ON conditions.federation_instance_key,
      conditions.federation_peer_capabilities, conditions.federation_peer_cursor,
      conditions.federation_peer_health, conditions.federation_source_receipt,
      conditions.federation_tombstone TO openconditions_federation;
    GRANT SELECT, INSERT, DELETE ON conditions.federation_peer_key TO openconditions_federation;
    GRANT SELECT, DELETE ON conditions.federation_lapsed_copy TO openconditions_federation;
    -- Admission and reconciliation write peer records, repair revision history
    -- and refresh the canonical view, including re-keying crowd observations.
    GRANT SELECT, INSERT, UPDATE ON conditions.situation, conditions.feature, conditions.offer,
      conditions.binding_queue TO openconditions_federation;
    GRANT SELECT, INSERT, DELETE ON conditions.situation_revision, conditions.feature_revision,
      conditions.offer_revision, conditions.record_relation, conditions.situation_effect,
      conditions.feature_canonical TO openconditions_federation;
    GRANT SELECT, INSERT, UPDATE, DELETE ON conditions.feature_component, conditions.feature_link,
      conditions.observation, conditions.observation_latest TO openconditions_federation;
    GRANT SELECT, INSERT ON conditions.contributor_receipt TO openconditions_federation;
    GRANT SELECT, INSERT, UPDATE (record_id), DELETE ON conditions.report_evidence TO openconditions_federation;
    GRANT SELECT (subject_id, subject_class), UPDATE (subject_id), DELETE ON conditions.sub_claim
      TO openconditions_federation;
    GRANT SELECT (key_id, reputation_alpha, reputation_beta, corroborated_count),
      UPDATE (reputation_alpha, reputation_beta, corroborated_count) ON conditions.reporter
      TO openconditions_federation;
  END IF;
END;
$$;
--> statement-breakpoint
REVOKE EXECUTE ON FUNCTION "conditions".grant_consumer_roles() FROM PUBLIC;
