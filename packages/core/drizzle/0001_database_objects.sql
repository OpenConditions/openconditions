-- What drizzle-kit cannot express: the partitioned observation history, the
-- storage settings of the latest readings, functions (among them the one
-- that grants the roles of OpenMapX's traffic tile and the contributions
-- service), the trigger that removes a deleted reporter's key, the federation
-- journal's first epoch and the record classes that have events by default. Everything
-- drizzle-kit can express is declared in the schema code and generated into
-- the baseline.
--
-- The clock that decides who may see something: this server's own. No caller
-- hands it over, so an instant a reader asks about says what held then and
-- never what the reader may have now.
CREATE FUNCTION "conditions".trusted_now() RETURNS timestamptz LANGUAGE sql STABLE AS $$
  SELECT now()
$$;
--> statement-breakpoint
-- Whether everything a source is read from was accepted since an instant: each
-- endpoint that vouches for a part of it, and at least one.
CREATE FUNCTION conditions.accepted_since(source text, since timestamptz) RETURNS boolean
LANGUAGE sql STABLE AS $$
  SELECT COALESCE(bool_and(COALESCE(e.accepted_at >= since, false)), false)
    FROM conditions.source_endpoint e
   WHERE e.source_id = source
     AND num_nonnulls(e.readings_until, e.offers_until, e.records_until) > 0
$$;
--> statement-breakpoint
-- A setup restore starts with no polls. A database restore brings back
-- previous acceptances, the last of them perhaps of its very instant.
CREATE FUNCTION conditions.accepted_after_restore() RETURNS TABLE(source text)
LANGUAGE sql STABLE AS $$
  SELECT s.source_id FROM conditions.instance_recovery r,
         (SELECT DISTINCT source_id FROM conditions.source_endpoint) s
   WHERE r.resumed_at IS NOT NULL
     AND conditions.accepted_since(s.source_id,
           CASE WHEN r.origin = 'setup' THEN 'epoch'::timestamptz ELSE r.restored_at + interval '1 microsecond' END)
$$;
--> statement-breakpoint
-- Whether this instance speaks for a source: no peer was chosen for it. Who
-- speaks for a source alone asks its publisher, publishes it and passes it on.
CREATE FUNCTION "conditions".source_is_own(source text) RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT NOT EXISTS (SELECT 1 FROM "conditions".source_authority a
                      WHERE a.source_id = source AND a.origin IS NOT NULL)
$$;
--> statement-breakpoint
-- Whether what a peer sent of a source is shown: this instance's own current
-- records of it are then not. Its history stays. It follows the choice of a
-- peer once the peer's source has been read whole.
CREATE FUNCTION "conditions".source_is_received(source text) RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT EXISTS (SELECT 1 FROM "conditions".source_authority a
                  WHERE a.source_id = source AND a.shown_origin IS NOT NULL)
$$;
--> statement-breakpoint
-- Has what is shown of a source follow the choice of who speaks for it, as soon
-- as the chosen one has been read whole since: a peer once no grant of the
-- source is still being read, this instance once every approved bulk feed
-- and the polling id itself have answered in full since the choice. A name
-- known only from the peer has no poll to wait for. All ids move together.
-- Called with every walk of a peer's source that ends and every accepted poll.
CREATE FUNCTION "conditions".settle_authority(src text, at timestamptz) RETURNS void
LANGUAGE sql AS $$
  -- The peer landing already locks its group. Local polls can finish on
  -- different connections. Serialize them before reading sibling acceptances
  -- in a fresh statement, in the same order as a switch and a peer landing.
  SELECT 1 FROM "conditions".source_approval p
    JOIN "conditions".source_authority a ON a.source_id = p.source_id
   WHERE a.source_id = src AND a.origin IS NULL FOR SHARE OF p;
  SELECT 1 FROM "conditions".source_authority a
    JOIN "conditions".source_authority s USING (logical_id)
   WHERE a.source_id = src AND a.origin IS NULL
   ORDER BY s.source_id FOR NO KEY UPDATE OF s;
  SELECT 1 FROM "conditions".source_authority a
    JOIN "conditions".source_authority s USING (logical_id)
    JOIN "conditions".peer_grant g ON g.source_id = s.source_id
   WHERE a.source_id = src AND a.origin IS NULL AND g.state <> 'closed'
   ORDER BY g.ref FOR UPDATE OF g;

  WITH required AS (
    SELECT s.source_id, s.origin, s.generation, unnest(s.required_selections) AS selection_hash
      FROM "conditions".source_authority a
      JOIN "conditions".source_authority s ON s.logical_id = a.logical_id AND s.origin = a.origin
     WHERE a.source_id = src AND a.origin IS NOT NULL
  ), grants AS (
    SELECT count(*) > 0 AND bool_and(g.ref IS NOT NULL AND g.state = 'current' AND g.controls_pending IS FALSE
           AND g.walk IS NULL AND g.missing = '{}' AND g.received_version <= g.base_version AND g.refused = 0
           AND LEAST(g.expires_at, g.shown_until) > GREATEST(at, "conditions".trusted_now())) AS read_whole
      FROM required r LEFT JOIN "conditions".peer_grant g
        ON g.source_id = r.source_id AND g.origin = r.origin
       AND g.authority_generation = r.generation AND g.selection_hash = r.selection_hash
  ), settled AS (
    UPDATE "conditions".source_authority t
       SET shown_origin = t.origin, shown_generation = t.generation
      FROM "conditions".source_authority a
     WHERE a.source_id = src AND t.shown_generation < t.generation
       AND t.logical_id = a.logical_id AND t.origin IS NOT DISTINCT FROM a.origin
       AND CASE WHEN a.origin IS NULL
             THEN NOT EXISTS (
               SELECT 1 FROM "conditions".source_authority s
                WHERE s.logical_id = a.logical_id AND s.origin IS NULL
                  AND (s.source_id = src OR EXISTS (
                    SELECT 1 FROM "conditions".source_approval f
                      JOIN "conditions".source c ON c.id = f.source_id
                     WHERE f.source_id = s.source_id AND f.review IS NOT NULL AND c.access_mode = 'bulk'))
                  AND NOT "conditions".accepted_since(s.source_id, s.chosen_at))
             ELSE (SELECT read_whole FROM grants) END
    RETURNING t.source_id, t.origin, t.generation)
  UPDATE "conditions".peer_grant g
     SET state = 'closed', reason = 'displaced', closed_at = at, walk = NULL
    FROM settled
   WHERE g.source_id = settled.source_id AND g.state <> 'closed'
     AND (g.origin, g.authority_generation) IS DISTINCT FROM (settled.origin, settled.generation)
$$;
--> statement-breakpoint
-- The compact observation history: one row per reading of a series in
-- observation_latest, holding only what varies between readings. Partitioned
-- first by the series' retention class (a property's raw-history days, 0 for
-- keep-everything), then by the reading's start, so retention drops whole
-- partitions. The ingest service creates and drops the partitions; a row with
-- no partition is an error, never a default partition. The fixed-width
-- columns come first, widest alignment first, so no row pays alignment
-- padding between them.
CREATE TABLE "conditions"."observation" (
	"series_id" bigint NOT NULL,
	"phenomenon_start" timestamp with time zone NOT NULL,
	"issued_at" timestamp with time zone DEFAULT '-infinity' NOT NULL,
	"fetched_at" timestamp with time zone NOT NULL,
	"recorded_at" timestamp with time zone NOT NULL,
	"phenomenon_end" timestamp with time zone,
	"result_time" timestamp with time zone,
	"valid_until" timestamp with time zone,
	"value_num" double precision,
	"fetch_id" bigint,
	"descriptor_id" bigint NOT NULL,
	"retention_days" smallint NOT NULL,
	"raw_part" smallint,
	"temporality" text NOT NULL,
	"aggregation" text NOT NULL,
	"value_money" numeric(14, 4),
	"value_text" text,
	"value_json" jsonb,
	"quality" jsonb,
	"baseline" jsonb,
	"extra" jsonb,
	CONSTRAINT "observation_pkey" PRIMARY KEY ("series_id", "phenomenon_start", "issued_at", "retention_days"),
	CONSTRAINT "observation_retention_days_check" CHECK ("retention_days" >= 0)
) PARTITION BY LIST ("retention_days");
--> statement-breakpoint
-- History is read by series through the primary key (it leads with
-- series_id) and dropped a partition at a time; only the hourly rollup reads
-- by time alone, an hour of a day partition. Readings arrive roughly in time
-- order, so a block range index serves that read for a few pages a
-- partition, where a btree on time took about a fifth of every row's bytes.
CREATE INDEX "observation_phenomenon_start_idx" ON "conditions"."observation" USING brin ("phenomenon_start");
--> statement-breakpoint
-- A latest row keeps its reading inline and its series template out of
-- line: a row grows past the tuple target only by its template (about a
-- kilobyte), whose storage EXTERNAL moves it to the TOAST table, and an
-- update that keeps it carries only its pointer; the reading's storage MAIN
-- keeps it in the row, so an update writes no TOAST entry. Rows of about a
-- kilobyte leave room on their page for heap-only updates. A flow source
-- rewrites tens of thousands of readings a minute; the template changes when
-- the site does.
ALTER TABLE "conditions"."observation_latest" ALTER COLUMN "template" SET STORAGE EXTERNAL;
--> statement-breakpoint
ALTER TABLE "conditions"."observation_latest" ALTER COLUMN "reading" SET STORAGE MAIN;
--> statement-breakpoint
ALTER TABLE "conditions"."observation_latest" SET (toast_tuple_target = 1200, fillfactor = 50);
--> statement-breakpoint
-- A latest row is updated in place by every poll of its source, and nearly
-- every update is heap-only: the next update or read of its page prunes
-- the old version, with no vacuum needed. The default thresholds count those
-- updates as if vacuum had to clean them up, so a flow source rewriting a
-- hundred thousand readings a minute had the table vacuumed every few
-- minutes and analysed every minute, each pass dirtying pages the updates
-- had just written. Vacuum is left for the index entries of the updates
-- that are not heap-only (category readings, expiries), when the dead rows
-- reach half the table, and analysis for when the table has changed twice
-- over: an update changes a reading, not the distribution of series the
-- planner reads.
ALTER TABLE "conditions"."observation_latest" SET (autovacuum_vacuum_scale_factor = 0.5, autovacuum_analyze_scale_factor = 2);
--> statement-breakpoint
-- A fused reading keeps the record IDs of its contributors once, in the
-- reading; its provenance is rebuilt from them when the record is read.
CREATE FUNCTION "conditions".observation_fusion_provenance(
  provenance jsonb, ids jsonb, local_id text
) RETURNS jsonb LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE
  merged jsonb;
  refs jsonb;
BEGIN
  IF provenance ->> 'origin' IS DISTINCT FROM 'derived'
     OR COALESCE(provenance ->> 'sourceId', '') NOT IN ('@fused', '@fused-public')
     OR jsonb_typeof(provenance -> 'derivedFrom') IS DISTINCT FROM 'object'
     OR provenance #>> '{derivedFrom,method}' IS DISTINCT FROM 'fusion'
     OR jsonb_typeof(provenance -> 'mergedSources') IS DISTINCT FROM 'array'
     OR jsonb_typeof(ids) IS DISTINCT FROM 'array'
     OR local_id IS NULL OR local_id !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'Invalid compact fused lineage' USING ERRCODE = '22023';
  END IF;
  IF jsonb_array_length(ids) = 0
     OR jsonb_array_length(ids) <> jsonb_array_length(provenance -> 'mergedSources')
     OR EXISTS (SELECT 1 FROM jsonb_array_elements(ids) WHERE jsonb_typeof(value) <> 'string')
     OR EXISTS (SELECT 1 FROM jsonb_array_elements(provenance -> 'mergedSources')
                WHERE jsonb_typeof(value) <> 'object') THEN
    RAISE EXCEPTION 'Invalid compact fused lineage' USING ERRCODE = '22023';
  END IF;
  SELECT jsonb_agg(value || jsonb_build_object('recordId', ids -> (ordinality - 1)::integer)
                   ORDER BY ordinality)
    INTO merged FROM jsonb_array_elements(provenance -> 'mergedSources') WITH ORDINALITY;
  SELECT jsonb_agg(jsonb_build_object('class', 'observation', 'id', value) ORDER BY ordinality)
    INTO refs FROM jsonb_array_elements(ids) WITH ORDINALITY;
  RETURN provenance || jsonb_build_object(
    'recordId', local_id, 'mergedSources', merged,
    'derivedFrom', (provenance -> 'derivedFrom') || jsonb_build_object('records', refs));
END
$$;
--> statement-breakpoint
-- The stored observation a latest row holds: its series template with the
-- reading's own fields, provenance merged and its ids made whole (`recordOf` in code).
CREATE FUNCTION "conditions".observation_record(template jsonb, reading jsonb)
RETURNS jsonb LANGUAGE sql IMMUTABLE AS $$
  SELECT (template - 'namespace' - 'provenance') || (reading - 'provenance' - '_ocFusionRecordIds')
      || jsonb_build_object('provenance',
           CASE WHEN reading ? '_ocFusionRecordIds' THEN
             conditions.observation_fusion_provenance(
               (template -> 'provenance') || COALESCE(reading -> 'provenance', '{}'::jsonb),
               reading -> '_ocFusionRecordIds', reading ->> 'id')
           ELSE (template -> 'provenance') || COALESCE(reading -> 'provenance', '{}'::jsonb) END)
      || jsonb_build_object(
           'id', 'oc:observation:' || (template ->> 'namespace') || ':' || (reading ->> 'id'),
           'canonicalId', encode(sha256(convert_to(
             '[' || to_json(template ->> 'namespace')::text || ','
                 || to_json(reading ->> 'id')::text || ']', 'UTF8')), 'hex'))
$$;
--> statement-breakpoint
CREATE FUNCTION "conditions".federation_is_own(rec jsonb, access_mode text) RETURNS boolean AS $$
  SELECT access_mode <> 'on_demand'
     AND jsonb_array_length(COALESCE(rec #> '{provenance,originChain}', '[]'::jsonb)) = 0
$$ LANGUAGE sql IMMUTABLE;
--> statement-breakpoint
-- The records of a source withheld from copies never leave the instance, as an
-- on-demand answer or a peer's record does not, nor do those of a source that
-- is read from a peer.
CREATE FUNCTION "conditions".federation_may_carry(rec jsonb, access_mode text, src text)
RETURNS boolean AS $$
  SELECT "conditions".federation_is_own(rec, access_mode) AND "conditions".source_is_own(src)
     AND NOT EXISTS (
       SELECT 1 FROM "conditions"."source" s WHERE s.id = src AND (s.withheld @> '{copy}'
          OR (rec #>> '{provenance,origin}' = 'derived' AND s.withheld @> '{share_derived}')))
$$ LANGUAGE sql STABLE;
--> statement-breakpoint
-- A situation as a peer is told of it: the stored record with its evidence.
CREATE FUNCTION "conditions".federation_situation_snapshot(s "conditions"."situation")
RETURNS jsonb AS $$
  SELECT CASE WHEN s.evidence_state IS NULL THEN s.record
    ELSE s.record || jsonb_build_object('evidence', jsonb_build_object(
      'state', s.evidence_state,
      'confidenceScore', s.confidence_score,
      'routingEligible', s.routing_eligible,
      'corroborations', s.corroborations)) END
$$ LANGUAGE sql STABLE;
--> statement-breakpoint
-- Whether the journal may have told of this instance's record `rec_id`, whose source may
-- be withheld from copies now: it has events, or its class is published and it
-- was stored by the time its source was last withheld (events a peer read
-- before that may since have been pruned). A record stored since, or of a
-- source withheld since it was added, never reached a peer: nothing of it, not
-- even a delete, is said.
CREATE FUNCTION "conditions".federation_was_shared(
  cls text, rec_id text, rec_created_at timestamptz, src text)
RETURNS boolean AS $$
  SELECT EXISTS (
           SELECT 1 FROM "conditions"."federation_outbox" o
            WHERE o.record_class = cls AND o.record_id = rec_id)
      OR (EXISTS (SELECT 1 FROM "conditions"."event_publication" e
                  WHERE e.record_class = cls AND e.source_id IN ('*', src))
          AND EXISTS (
           SELECT 1 FROM "conditions"."source" s
            WHERE s.id = src
              AND (NOT s.withheld @> '{copy}' OR rec_created_at <= s.copy_withheld_since)))
$$ LANGUAGE sql STABLE;
--> statement-breakpoint
-- Flow credits and permissions. Credits are captured when a measurement is
-- written, never at feature rendering; captured provenance is authoritative
-- and never joins the mutable source catalogue. Native identity remains in
-- rights/contributing; display identity follows the parent.
CREATE FUNCTION conditions.flow_credit_union(credits jsonb)
RETURNS jsonb LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT COALESCE(jsonb_agg(value ORDER BY value::text), '[]'::jsonb)
  FROM (SELECT DISTINCT flat.value FROM jsonb_array_elements(COALESCE(credits, '[]'::jsonb)) entry
    CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(entry.value) = 'array'
      THEN entry.value ELSE jsonb_build_array(entry.value) END) flat
    WHERE jsonb_typeof(flat.value) = 'object') c;
$$;
--> statement-breakpoint
CREATE FUNCTION conditions.flow_field_sources(fields jsonb)
RETURNS jsonb LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT jsonb_object_agg(key, ids) FROM (
    SELECT f.key, COALESCE(jsonb_agg(DISTINCT c.value->>'sourceId' ORDER BY c.value->>'sourceId')
      FILTER (WHERE c.value->>'sourceId' IS NOT NULL), '[]'::jsonb) AS ids
    FROM jsonb_each(fields) f LEFT JOIN LATERAL jsonb_array_elements(f.value) c ON true
    GROUP BY f.key
  ) values_by_field;
$$;
--> statement-breakpoint
CREATE FUNCTION conditions.flow_native_field_sources(fields jsonb, native_source text)
RETURNS jsonb LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT jsonb_object_agg(key, ids) FROM (
    SELECT f.key, COALESCE(jsonb_agg(DISTINCT CASE WHEN c.value->>'sourceId' = 'openstreetmap'
        THEN 'openstreetmap' ELSE native_source END ORDER BY CASE WHEN c.value->>'sourceId' = 'openstreetmap'
        THEN 'openstreetmap' ELSE native_source END) FILTER (WHERE c.value IS NOT NULL), '[]'::jsonb) AS ids
    FROM jsonb_each(fields) f LEFT JOIN LATERAL jsonb_array_elements(f.value) c ON true GROUP BY f.key
  ) values_by_field;
$$;
--> statement-breakpoint
CREATE FUNCTION conditions.flow_known_fields(fields jsonb)
RETURNS jsonb LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT COALESCE(jsonb_object_agg(key,value),'{}'::jsonb) FROM jsonb_each(fields)
  WHERE jsonb_typeof(value) = 'array' AND jsonb_array_length(value) > 0;
$$;
--> statement-breakpoint
-- Captured scoped licence definitions travel with the selected measurement
-- receipts. Permission selection still uses reviewed source IDs and rights.
CREATE FUNCTION conditions.flow_osm_credit()
RETURNS jsonb LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT '[{"sourceId":"openstreetmap","name":"OpenStreetMap","url":"https://www.openstreetmap.org/copyright","licensing":{"version":1,"bindings":[{"scope":"data","subject":"OpenStreetMap","license":{"kind":"spdx","expression":"ODbL-1.0"}}]},"attributionText":"© OpenStreetMap contributors"}]'::jsonb;
$$;
--> statement-breakpoint
-- Current affirmative policy is synchronized from the reviewed JS registry at boot.
-- Missing measurement evidence and unrecognized IDs fail closed; credits never authorize use.
CREATE FUNCTION conditions.flow_public_licenses(licenses text[])
RETURNS boolean LANGUAGE sql STABLE PARALLEL SAFE AS $$
  SELECT licenses IS NOT NULL AND cardinality(licenses) > 0
    AND NOT EXISTS (SELECT 1 FROM unnest(licenses) l(license)
      WHERE l.license IS NULL OR NOT EXISTS (
        SELECT 1 FROM conditions.public_license_policy p WHERE p.license = l.license));
$$;
--> statement-breakpoint
-- Null/empty member evidence poisons the union instead of silently disappearing.
CREATE FUNCTION conditions.flow_permission_union(inputs jsonb)
RETURNS text[] LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT CASE WHEN inputs IS NOT NULL AND jsonb_array_length(inputs) > 0
    AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(inputs) i
      WHERE jsonb_typeof(i) <> 'array' OR i = '[]'::jsonb)
    THEN ARRAY(SELECT DISTINCT l.license FROM jsonb_array_elements(inputs) i
      CROSS JOIN LATERAL jsonb_array_elements_text(i) l(license) ORDER BY l.license) END;
$$;
--> statement-breakpoint
-- One projection serves native and explicitly captured upstream sources alike.
CREATE FUNCTION conditions.flow_credit_licensing(supplied jsonb)
RETURNS jsonb LANGUAGE plpgsql IMMUTABLE PARALLEL SAFE AS $$
DECLARE
  captured jsonb := supplied->'licensing';
  captured_url text := NULLIF(supplied->>'licenseUrl','');
  declarations jsonb;
  matched integer;
BEGIN
  IF captured_url IS NULL OR EXISTS (
    SELECT 1 FROM jsonb_array_elements(COALESCE(captured->'declarations','[]'::jsonb)) d WHERE d->>'url'=captured_url
    UNION ALL
    SELECT 1 FROM jsonb_array_elements(COALESCE(captured->'bindings','[]'::jsonb)) b WHERE b #>> '{license,url}'=captured_url
  ) THEN RETURN captured; END IF;
  captured := COALESCE(captured,'{"version":1,"bindings":[]}'::jsonb);
  declarations := COALESCE(captured->'declarations','[]'::jsonb);
  SELECT ordinality::integer-1 INTO matched FROM jsonb_array_elements(declarations) WITH ORDINALITY d(value,ordinality)
    WHERE d.value->>'text'=supplied->>'license' AND NOT d.value ? 'url' ORDER BY ordinality LIMIT 1;
  IF matched IS NOT NULL THEN
    declarations := jsonb_set(declarations,ARRAY[matched::text],(declarations->matched)||jsonb_build_object('url',captured_url));
  ELSE
    IF jsonb_array_length(declarations)>=64 OR length(supplied->>'license')>1000 THEN
      RAISE EXCEPTION 'captured licence URL exceeds portable declaration capacity';
    END IF;
    declarations := declarations || jsonb_build_array(jsonb_strip_nulls(jsonb_build_object('text',supplied->>'license','url',captured_url)));
  END IF;
  RETURN jsonb_set(captured,'{declarations}',declarations);
END;
$$;
--> statement-breakpoint
CREATE FUNCTION conditions.flow_source_credit(native_source text, supplied jsonb)
RETURNS jsonb LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT COALESCE(jsonb_agg(jsonb_strip_nulls(jsonb_build_object(
    'sourceId', COALESCE(NULLIF(supplied->>'parentSourceId',''),native_source),
    'name', COALESCE(NULLIF(supplied->>'name',''),supplied->>'provider'),
    'url',supplied->>'url','licensing',conditions.flow_credit_licensing(supplied),
    'attributionText',supplied->>'provider','publisher',supplied->'publisher'
  ))),'[]'::jsonb)
  WHERE COALESCE(NULLIF(supplied->>'name',''),supplied->>'provider') IS NOT NULL;
$$;
--> statement-breakpoint
CREATE FUNCTION conditions.flow_credit(native_source text, supplied jsonb, upstream jsonb DEFAULT '[]'::jsonb)
RETURNS jsonb LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  WITH credits AS (
    SELECT 0 AS ord,c.value AS credit FROM jsonb_array_elements(conditions.flow_source_credit(native_source,supplied)) c
    UNION ALL
    SELECT 1,c.value FROM jsonb_array_elements(COALESCE(upstream,'[]'::jsonb)) u
    CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN u.value ? 'source'
      THEN conditions.flow_source_credit(u.value #>> '{source,sourceId}',u.value #> '{source,attribution}')
      ELSE CASE WHEN NULLIF(u.value->>'publisher','') IS NOT NULL
        THEN jsonb_build_array(jsonb_strip_nulls(jsonb_build_object(
          'sourceId',COALESCE(NULLIF(supplied->>'parentSourceId',''),native_source),
          'name',COALESCE(NULLIF(supplied->>'name',''),supplied->>'provider') || ' – ' || (u.value->>'publisher'),
          'licensing',u.value->'licensing','attributionText',u.value->>'attribution',
          'publisher',jsonb_build_object('name',u.value->>'publisher')
        ))) ELSE '[]'::jsonb END END) c
  ) SELECT COALESCE(jsonb_agg(credit ORDER BY ord,credit::text),'[]'::jsonb)
    FROM (SELECT credit,min(ord) AS ord FROM credits GROUP BY credit) unique_credits;
$$;
--> statement-breakpoint
-- Both declared selectors remain policy facts even for unsealed custom inputs.
CREATE FUNCTION conditions.flow_receipt_permissions(receipt_ids text[], complete boolean, receipt_version integer)
RETURNS text[] LANGUAGE sql STABLE PARALLEL SAFE AS $$
  SELECT CASE WHEN complete IS TRUE THEN conditions.flow_permission_union(jsonb_agg(
    CASE WHEN r.provenance #>> '{attribution,license}' IS NOT NULL THEN to_jsonb(
      ARRAY[r.provenance #>> '{attribution,license}'] || ARRAY(
        SELECT l.license FROM jsonb_array_elements(COALESCE(r.provenance->'upstream','[]'::jsonb)) u
        CROSS JOIN LATERAL(VALUES (CASE WHEN u ? 'license' THEN COALESCE(u->>'license','') END),(CASE WHEN u ? 'source' THEN COALESCE(u #>> '{source,attribution,license}','') END)) l(license)
        WHERE l.license IS NOT NULL)) END)) END
  FROM unnest(receipt_ids) ids(receipt_id)
  LEFT JOIN conditions.contributor_receipt r ON r.id=ids.receipt_id AND r.version=receipt_version;
$$;
--> statement-breakpoint
-- Which database this is: its OID, and the identifier of the cluster where
-- this role may read it.
CREATE FUNCTION "conditions".this_database(OUT oid bigint, OUT cluster bigint)
LANGUAGE plpgsql STABLE PARALLEL SAFE SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  SELECT d.oid::bigint INTO this_database.oid FROM pg_database d WHERE d.datname = current_database();
  IF has_function_privilege('pg_control_system()', 'EXECUTE') THEN
    SELECT s.system_identifier INTO this_database.cluster FROM pg_control_system() s;
  END IF;
END;
$$;
--> statement-breakpoint
-- The instance is sealed into the database it is written in. A restore brings the
-- row back before this trigger, and with it the name of the database it came from.
CREATE FUNCTION "conditions".instance_identity_place() RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  SELECT d.oid, d.cluster INTO NEW.database_oid, NEW.system_identifier
    FROM conditions.this_database() d;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER instance_identity_place BEFORE INSERT ON "conditions"."instance_identity"
  FOR EACH ROW EXECUTE FUNCTION "conditions".instance_identity_place();
--> statement-breakpoint
-- Whether the instance was restored and its operator did not have it go on yet:
-- nobody may ask, serve or answer for it. So it is by itself in any database
-- but the one it was sealed in, as long as nobody noted the restore.
CREATE FUNCTION "conditions".instance_is_held() RETURNS boolean
LANGUAGE plpgsql STABLE PARALLEL SAFE SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  RETURN EXISTS (SELECT FROM conditions.instance_recovery WHERE resumed_at IS NULL)
    OR EXISTS (SELECT FROM conditions.instance_identity i, conditions.this_database() here
                WHERE i.database_oid <> here.oid OR i.system_identifier <> here.cluster);
END;
$$;
--> statement-breakpoint
-- A backup cannot prove what was revoked since it was taken. Keep only the
-- grant handles for late controls. Reopening one requires a new baseline and
-- replay of its history. Erasure digests outlive the grants.
CREATE FUNCTION "conditions".reset_received(at timestamptz) RETURNS void LANGUAGE sql AS $$
  UPDATE "conditions".peer_grant SET state = 'closed', reason = 'restored',
    closed_at = COALESCE(closed_at, at), baseline = baseline + 1,
    walk = NULL, base = NULL, base_version = NULL, base_at = NULL, missing = '{}',
    event_version = NULL, event_ordinal = NULL, control_version = NULL, control_ordinal = NULL,
    history_revision = history_revision + 1, mark_revision = mark_revision + 1,
    controls_pending = false, control_revision = control_revision + 1,
    polled_at = NULL, poll_started_at = NULL, readings_until = NULL, records_until = NULL, offers_until = NULL,
    received_version = 0, boundary_at = NULL
$$;
--> statement-breakpoint
-- What a host calls in a database it restored from a backup, as its owner and
-- before any service connects: the instance is held from then on, and what it had
-- under way is over. OpenMapX calls a function of this name and these arguments
-- in every schema that has one; its answer is for the operator. `taken_at` is when the
-- backup was taken; unknown, the last sign of the services in it counts. An
-- instance that is held already stays so since the earlier of the two.
CREATE FUNCTION "conditions".after_restore(backup text, taken_at timestamptz) RETURNS text
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  base bigint;
  since timestamptz;
  volume jsonb;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('openconditions'), hashtext('restore'));
  IF NOT EXISTS (SELECT FROM conditions.instance_identity) THEN RETURN NULL; END IF;
  IF NOT EXISTS (SELECT FROM conditions.instance_recovery WHERE resumed_at IS NULL) THEN
    INSERT INTO conditions.instance_state AS s (id, revision) VALUES (1, 0)
      ON CONFLICT (id) DO UPDATE SET updated_at = now() RETURNING s.revision INTO base;
    since := LEAST(now(), COALESCE(taken_at,
      (SELECT max(COALESCE(released_at, expires_at - interval '1 minute'))
         FROM conditions.ingest_role_lease),
      (SELECT max(at) FROM conditions.instance_decision), now()));
    SELECT report -> 'heavyVolume' INTO volume FROM conditions.instance_recovery;
    DELETE FROM conditions.instance_recovery;
    INSERT INTO conditions.instance_recovery (origin, exported_at, exported_revision, report)
    VALUES ('database', since, base,
            jsonb_strip_nulls(jsonb_build_object('backup', backup, 'heavyVolume', volume)));
    -- Dated files survive, but the restored listing is not a current snapshot.
    DELETE FROM conditions.archive_file;
    -- A database rolled back in place looks like the one peers read from, and is not:
    -- without its row the journal answers nobody until the federation service, at its
    -- start, begins another history of every source, which voids every place and grant of before.
    DELETE FROM conditions.federation_journal;
    PERFORM conditions.reset_received(now());
    UPDATE conditions.source_approval SET generation = generation + 1, updated_at = now(),
      blocked = CASE WHEN blocked = 'unused' THEN blocked ELSE 'recovering' END
     WHERE review IS NOT NULL;
    UPDATE conditions.instance_state SET revision = base + 1, restricted_revision = base + 1,
      updated_at = now();
    INSERT INTO conditions.instance_decision
      (actor, reason, action, base_revision, revision, outcome, review, result)
    VALUES ('host:restore', 'the database was restored from a backup', 'restore', base, base + 1,
            'committed', jsonb_strip_nulls(jsonb_build_object('origin', 'database',
              'backup', backup, 'takenAt', conditions.iso_instant(since))), '{}');
  ELSE
    UPDATE conditions.instance_recovery SET exported_at = LEAST(exported_at, taken_at),
      report = report || jsonb_strip_nulls(jsonb_build_object('backup', backup));
  END IF;
  SELECT exported_at INTO since FROM conditions.instance_recovery;
  RETURN format('OpenConditions is held: it contacts no publisher and serves nothing. Repeat what '
    'was denied, revoked, erased or blocked since %s, then run in its ingest container: '
    'node dist/instance.js setup resume --previous-stopped --restrictions-current --reason "<why>"',
    conditions.iso_instant(since));
END;
$$;
--> statement-breakpoint
REVOKE EXECUTE ON FUNCTION "conditions".after_restore(text, timestamptz) FROM PUBLIC;
--> statement-breakpoint
-- Whether the speeds of the road segments are of now, and may be shown. A
-- refresh that stopped leaves its rows as they were, so what it wrote counts
-- only as long as the readings it was made of: a quarter of an hour. Whoever
-- reads them here asks no service, so a held instance shows none by this.
CREATE FUNCTION conditions.segment_speeds_current()
RETURNS boolean LANGUAGE sql STABLE PARALLEL SAFE AS $$
  SELECT EXISTS (
    SELECT 1 FROM conditions.segment_speed_publication p
      JOIN conditions.road_graph_state g ON g.singleton AND g.status = 'ready'
        AND g.generation = p.graph_generation
     WHERE p.published_at <= statement_timestamp()
       AND p.published_at > statement_timestamp() - interval '15 minutes')
     AND NOT conditions.instance_is_held();
$$;
--> statement-breakpoint
-- The traffic-flow vector tile OpenMapX serves through Martin; its signature
-- is the contract. Measurements are shown only while they are current, where
-- every licence the measurement depends on is public and every contributing
-- source lets products of its data be passed on; the OpenStreetMap geometry
-- is always shown.
CREATE FUNCTION conditions.segment_flow(z integer, x integer, y integer, query_params json)
RETURNS bytea AS $$
DECLARE bounds geometry := ST_TileEnvelope(z, x, y); mvt bytea;
  speeds_current boolean := conditions.segment_speeds_current();
BEGIN
  SELECT ST_AsMVT(t, 'segment_flow', 4096, 'geom') INTO mvt FROM (
    SELECT s.segment_id, s.dir, s.highway,
      sp.from_fraction, sp.to_fraction, sp.speed_ratio, sp.los, sp.confidence, sp.current_kph, sp.free_flow_kph,
      1 AS lineage_version,
      COALESCE(sp.field_sources, jsonb_build_object('geometry', jsonb_build_array('openstreetmap')))::text AS field_sources,
      COALESCE(sp.field_contributors, jsonb_build_object('geometry', conditions.flow_osm_credit()))::text AS field_contributors,
      COALESCE(sp.field_lineage_complete, jsonb_build_object('geometry',true,'speed',sp.current_kph IS NULL,'freeFlow',sp.free_flow_kph IS NULL,'ratio',sp.speed_ratio IS NULL,'los',sp.los IS NULL,'confidence',sp.confidence IS NULL))::text AS field_lineage_complete,
      ST_AsMVTGeom(ST_Transform(CASE WHEN sp.segment_id IS NULL THEN s.geom ELSE ST_LineSubstring(s.geom, sp.from_fraction, sp.to_fraction) END, 3857), bounds, 4096, 64, true) AS geom
    FROM conditions.road_segment s
    LEFT JOIN conditions.segment_speed sp ON speeds_current AND sp.segment_id = s.segment_id
      AND sp.expires_at > statement_timestamp()
      AND conditions.flow_public_licenses(sp.permission_licenses)
      AND NOT EXISTS (SELECT 1 FROM conditions.source scope_source
        WHERE scope_source.id = ANY(sp.contributing)
          AND (scope_source.pending_removal IS NOT NULL OR scope_source.withheld @> '{share_derived}'))
    WHERE s.min_zoom <= z AND s.geom && ST_Transform(bounds, 4326)
  ) t WHERE t.geom IS NOT NULL;
  RETURN COALESCE(mvt, ''::bytea);
END;
$$ LANGUAGE plpgsql STABLE STRICT PARALLEL SAFE;
--> statement-breakpoint
-- Deleting a crowd reporter also removes its key from what it reported, in
-- the deleting transaction, whoever deletes it: its latest crowd readings,
-- its crowd situations and their revisions lose `provenance.reporter` (the
-- whole object: a reporter without its key is not a valid record, a record
-- without a reporter is). The rows are found through the reporter's evidence,
-- which still names the key until the delete clears it, so no index on the
-- readings is needed and flow updates stay heap-only. No reader is ever
-- shown a reporter and no event holds one, so the rows keep their versions
-- and nothing is journalled. Its caller holds the crowd lock first, as
-- landings do, so a landing never writes the key back.
CREATE FUNCTION "conditions".reporter_strip_key() RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  UPDATE "conditions"."observation_latest" AS l
     SET reading = l.reading #- '{provenance,reporter}'
   WHERE l.crowd_record_id IS NOT NULL
     AND l.crowd_record_id IN (
       SELECT e.record_id FROM "conditions"."report_evidence" AS e
        WHERE e.actor_key_id = OLD.key_id AND e.record_class = 'observation')
     AND l.reading #>> '{provenance,reporter,keyId}' = OLD.key_id;
  UPDATE "conditions"."situation" AS s
     SET record = s.record #- '{provenance,reporter}'
   WHERE s.id IN (
       SELECT e.record_id FROM "conditions"."report_evidence" AS e
        WHERE e.actor_key_id = OLD.key_id AND e.record_class = 'situation')
     AND s.record #>> '{provenance,reporter,keyId}' = OLD.key_id;
  UPDATE "conditions"."situation_revision" AS r
     SET snapshot = r.snapshot #- '{provenance,reporter}'
   WHERE r.situation_id IN (
       SELECT e.record_id FROM "conditions"."report_evidence" AS e
        WHERE e.actor_key_id = OLD.key_id AND e.record_class = 'situation')
     AND r.snapshot #>> '{provenance,reporter,keyId}' = OLD.key_id;
  RETURN OLD;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER reporter_strip_key BEFORE DELETE ON "conditions"."reporter"
  FOR EACH ROW EXECUTE FUNCTION "conditions".reporter_strip_key();
--> statement-breakpoint
-- What is received from peers, as every reader of the present sees it. The
-- functions below are the one place that decides whether a received record
-- holds and until when: the APIs, the tiles, the exports and any other SQL
-- read them, never the tables. `at` is the instant asked about, and `use` what
-- the reader does with them: a grant names the uses it was given for, and what
-- was received under it is there for those alone. A reader that says nothing
-- displays them.
CREATE FUNCTION "conditions".iso_instant(t timestamptz) RETURNS text LANGUAGE sql STABLE AS $$
  SELECT to_char(t AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
$$;
--> statement-breakpoint
-- A local denial applies under every name chosen here for the source.
CREATE FUNCTION "conditions".peer_source_allows(src text, purpose text)
RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT purpose IN ('read', 'share', 'derive', 'share_derived', 'keep')
    AND NOT EXISTS (
      SELECT FROM "conditions".source s
       WHERE s.id IN (
         SELECT src UNION ALL
         SELECT b.source_id FROM "conditions".source_authority a
           JOIN "conditions".source_authority b USING (logical_id) WHERE a.source_id = src)
         AND s.withheld && ARRAY['read', purpose])
$$;
--> statement-breakpoint
-- Fence history under every local name, including aliases added after a
-- release. Reclamation can continue after a new replay has started.
CREATE FUNCTION "conditions".discard_forbidden_events(src text) RETURNS void LANGUAGE sql AS $$
  UPDATE conditions.peer_grant g
     SET history_revision = history_revision + 1, event_version = NULL, event_ordinal = NULL
   WHERE (g.source_id = src OR EXISTS (
     SELECT FROM conditions.source_authority a
     JOIN conditions.source_authority b USING (logical_id)
     WHERE a.source_id = src AND b.source_id = g.source_id))
     AND NOT conditions.peer_source_allows(g.source_id, 'keep')
$$;
--> statement-breakpoint
-- Close the old grant synchronously, including grants under other local
-- names of the source. Otherwise a denial and its reversal between checks
-- would leave the old baseline and in-flight work valid.
CREATE FUNCTION "conditions".reconsider_received() RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF TG_TABLE_NAME = 'source_authority' THEN
    PERFORM conditions.discard_forbidden_events(NEW.source_id);
    RETURN NEW;
  END IF;
  IF NEW.withheld IS DISTINCT FROM OLD.withheld THEN
    UPDATE conditions.peer_grant g
       SET state = 'closed', reason = 'policy', closed_at = now(), walk = NULL
     WHERE g.state <> 'closed' AND (g.source_id = NEW.id OR EXISTS (
       SELECT FROM conditions.source_authority a
       JOIN conditions.source_authority b USING (logical_id)
       WHERE a.source_id = NEW.id AND b.source_id = g.source_id));
    IF NEW.withheld && ARRAY['keep','read'] THEN
      PERFORM conditions.discard_forbidden_events(NEW.id);
    END IF;
  END IF;
  -- The subscriber may miss the entire prohibition, even on a closed grant.
  IF (NEW.withheld @> '{copy}' AND NOT OLD.withheld @> '{copy}')
     OR (NEW.access_mode <> 'bulk' AND OLD.access_mode = 'bulk') THEN
    UPDATE conditions.federation_grant SET withdrawn_through = generation,
           closed_at = COALESCE(closed_at, now()), closed_reason = 'withdrawn'
     WHERE source_id = NEW.id AND withdrawn_through < generation;
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER reconsider_received AFTER INSERT OR UPDATE ON "conditions"."source"
  FOR EACH ROW EXECUTE FUNCTION "conditions".reconsider_received();
--> statement-breakpoint
CREATE TRIGGER reconsider_received_alias AFTER INSERT OR UPDATE OF logical_id ON "conditions"."source_authority"
  FOR EACH ROW EXECUTE FUNCTION "conditions".reconsider_received();
--> statement-breakpoint
-- The grants whose records may be shown at `at`: read whole at least once,
-- not run out, neither now nor by then, heard of their peer lately enough
-- (`shown_until`), the peer not blocked here, and the origin that is shown of
-- the source, by the same choice. The crowd's reports
-- are each instance's own, so no choice is made between them. `readings_until`,
-- `offers_until` and `records_until` are how long the publisher's polls of the
-- source carry each (`source_evidence` there); null for a source nobody polls.
-- `shown_until` goes with them, since what rests on a grant ends with it too.
CREATE FUNCTION "conditions".peer_grants_in_force(at timestamptz, use text DEFAULT 'display', purpose text DEFAULT 'read')
RETURNS TABLE (ref bigint, origin text, source_id text, epoch uuid, baseline integer, expires_at timestamptz,
  shown_until timestamptz, readings_until timestamptz, offers_until timestamptz, records_until timestamptz)
LANGUAGE sql STABLE AS $$
  SELECT g.ref, g.origin, g.source_id, g.epoch, g.baseline, g.expires_at, g.shown_until,
         g.readings_until, g.offers_until, g.records_until
    FROM "conditions".peer_grant g
   WHERE g.state = 'current' AND g.expires_at > GREATEST(at, "conditions".trusted_now())
     AND g.shown_until > "conditions".trusted_now()
     AND NOT "conditions".instance_is_held()
     AND "conditions".peer_source_allows(g.source_id, purpose)
     AND COALESCE(g.terms -> 'uses', '["display"]') ? use
     AND NOT EXISTS (SELECT 1 FROM "conditions".federation_blocklist b WHERE b.peer_id = g.origin)
     AND (g.source_id = 'crowd' OR EXISTS (
       SELECT 1 FROM "conditions".source_authority a
        WHERE a.source_id = g.source_id AND a.shown_origin = g.origin
          AND a.shown_generation = g.authority_generation))
$$;
--> statement-breakpoint
-- A received record as it is shown: with the receipt that says who sent it
-- and, where the time it holds until is not the one it states, that time.
CREATE FUNCTION "conditions".peer_shown(
  record jsonb, origin text, received_at timestamptz, holds_until timestamptz, polled_state boolean
) RETURNS jsonb LANGUAGE sql STABLE AS $$
  SELECT jsonb_set(record, '{provenance,originChain}', jsonb_build_array(jsonb_build_object(
             'instanceId', origin, 'viaPeer', origin,
             'receivedAt', "conditions".iso_instant(received_at))))
      || CASE WHEN (record #>> '{freshness,expiresAt}')::timestamptz IS NOT DISTINCT FROM holds_until
           THEN '{}'::jsonb
           ELSE jsonb_build_object('freshness', (record -> 'freshness')
             || jsonb_build_object('expiresAt', "conditions".iso_instant(holds_until))) END
      || CASE WHEN polled_state
           THEN jsonb_build_object('validUntil', "conditions".iso_instant(holds_until))
           ELSE '{}'::jsonb END
$$;
--> statement-breakpoint
-- What is gone with an erased record: the record itself, a reading or an offer
-- of it and what was derived from it. Its publisher erases those as well.
CREATE FUNCTION "conditions".peer_record_erased(digests text[], id text, body jsonb)
RETURNS boolean LANGUAGE sql IMMUTABLE AS $$
  SELECT EXISTS (
    SELECT FROM (
      SELECT unnest(ARRAY[id, body #>> '{subject,featureId}', body #>> '{subject,situationId}',
                          body #>> '{subject,id}']) AS name
      UNION ALL SELECT value ->> 'id' FROM jsonb_array_elements(body #> '{provenance,derivedFrom,records}')
      UNION ALL SELECT value FROM jsonb_array_elements_text(body -> '_ocFusionRecordIds')
    ) names WHERE encode(sha256(convert_to(name, 'UTF8')), 'hex') = ANY(digests))
$$;
--> statement-breakpoint
-- Whether the body only refers to an erased record. What it says of its own
-- stands, without the reference.
CREATE FUNCTION "conditions".peer_refers_erased(digests text[], body jsonb)
RETURNS boolean LANGUAGE sql IMMUTABLE AS $$
  SELECT EXISTS (
    SELECT FROM jsonb_array_elements(body -> 'relations') r
     WHERE encode(sha256(convert_to(r.value #>> '{ref,id}', 'UTF8')), 'hex') = ANY(digests))
$$;
--> statement-breakpoint
-- The body without its relations to what the peer's pending erasures name.
-- The disposal stores it so, under a hash of its own.
CREATE FUNCTION "conditions".peer_unrelated(peer text, body jsonb)
RETURNS jsonb LANGUAGE sql STABLE AS $$
  SELECT CASE WHEN EXISTS (SELECT FROM conditions.peer_erasure w
                            WHERE w.origin = peer AND conditions.peer_refers_erased(w.digests, body))
    THEN (SELECT (body - 'relations') || CASE WHEN count(*) = 0 THEN '{}'::jsonb
                   ELSE jsonb_build_object('relations', jsonb_agg(r.value ORDER BY r.nth)) END
            FROM jsonb_array_elements(body -> 'relations') WITH ORDINALITY r(value, nth)
           WHERE NOT EXISTS (
             SELECT FROM conditions.peer_erasure w WHERE w.origin = peer
               AND encode(sha256(convert_to(r.value #>> '{ref,id}', 'UTF8')), 'hex') = ANY(w.digests)))
    ELSE body END
$$;
--> statement-breakpoint
-- Inspect both components of a reading, with its unabridged id. No publisher
-- takes a relation out of a reading, so one that refers to an erased record goes.
CREATE FUNCTION "conditions".peer_reading_erased(digests text[], feature text, template jsonb, reading jsonb)
RETURNS boolean LANGUAGE sql IMMUTABLE AS $$
  SELECT conditions.peer_record_erased(digests, feature, template)
      OR conditions.peer_record_erased(digests,
           'oc:observation:' || (template ->> 'namespace') || ':' || (reading ->> 'id'), reading)
      OR conditions.peer_refers_erased(digests, reading)
$$;
--> statement-breakpoint
-- Events of a dependent current record go with it, even a bodyless exit.
-- The disposal pass visits events before releasing those current records.
-- One that only refers to an erased record keeps what else happened to it.
CREATE FUNCTION "conditions".peer_event_gone(digests text[], peer text, id text, body jsonb)
RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT conditions.peer_record_erased(digests, id, body) OR EXISTS (
    SELECT FROM conditions.peer_record r WHERE r.origin = peer AND r.record_id = id
      AND conditions.peer_record_erased(digests, r.record_id, r.record))
$$;
--> statement-breakpoint
-- The received situations, features and offers that hold at `at`. A record in
-- several grants holds as long as the longest of them carries it.
CREATE FUNCTION "conditions".peer_records(at timestamptz, use text DEFAULT 'display', purpose text DEFAULT 'read')
RETURNS TABLE (ref bigint, class text, id text, instance_id text, source_id text, origin text,
  kind text, type text, subtype text, domain text, subject_id text, geom geometry, reach geometry,
  expires_at timestamptz, record jsonb)
LANGUAGE sql STABLE AS $$
  SELECT r.ref, r.class, r.record_id, r.origin, r.source_id, r.record_origin, r.kind, r.type,
         r.subtype, r.domain, r.subject_id, r.geom, r.reach, held.until,
         "conditions".peer_shown(CASE WHEN r.record ? 'relations'
           THEN "conditions".peer_unrelated(r.origin, r.record) ELSE r.record END,
           r.origin, r.received_at, held.until, false)
    FROM "conditions".peer_record r
   CROSS JOIN LATERAL (
     SELECT max(LEAST(
              m.expires_at,
              CASE WHEN r.record_origin <> 'crowd'
                THEN CASE WHEN r.class = 'offer' THEN g.offers_until ELSE g.records_until END END,
              g.expires_at, g.shown_until)) AS until
       FROM "conditions".peer_member m
       JOIN "conditions".peer_grants_in_force(at, use, purpose) g
         ON g.ref = m.grant_ref AND g.baseline = m.baseline
      WHERE m.class = r.class AND m.item = r.ref AND m.shared_version = r.version
        AND g.epoch = r.epoch AND g.origin = r.origin AND g.source_id = r.source_id) held
   WHERE held.until > at
     AND NOT EXISTS (
       SELECT FROM conditions.peer_erasure w WHERE w.origin = r.origin
         AND conditions.peer_record_erased(w.digests, r.record_id, r.record))
     AND (r.record_origin <> 'derived' OR "conditions".peer_source_allows(r.source_id,
          CASE WHEN purpose IN ('share', 'share_derived') THEN 'share_derived' ELSE 'derive' END))
$$;
--> statement-breakpoint
-- The received readings that hold at `at`, each at most as long as the
-- source's polls carry one, as at its publisher. A state without an end of its
-- own says that end as its validity.
CREATE FUNCTION "conditions".peer_readings(at timestamptz, use text DEFAULT 'display', purpose text DEFAULT 'read')
RETURNS TABLE (ref bigint, instance_id text, source_id text, origin text, subject_key text,
  property text, qualifier_key text, subject_kind text, feature_id text, component_key text,
  effective_from timestamptz, value_num double precision, geom geometry, template jsonb,
  expires_at timestamptz, record jsonb)
LANGUAGE sql STABLE AS $$
  SELECT s.ref, s.origin, s.source_id, s.template #>> '{provenance,origin}', s.subject_key,
         s.property, s.qualifier_key, s.subject_kind, s.feature_id, s.component_key,
         d.effective_from, d.value_num, s.geom, s.template, held.until,
         "conditions".peer_shown("conditions".observation_record(s.template, d.reading),
           s.origin, d.received_at, held.until, s.polled_state AND d.valid_until IS NULL)
    FROM "conditions".peer_series s
    JOIN "conditions".peer_reading d ON d.series = s.ref
   CROSS JOIN LATERAL (
     SELECT max(LEAST(d.valid_until,
              m.expires_at,
              CASE WHEN s.source_id <> 'crowd' THEN g.readings_until END,
              g.expires_at, g.shown_until)) AS until
       FROM "conditions".peer_member m
       JOIN "conditions".peer_grants_in_force(at, use, purpose) g
         ON g.ref = m.grant_ref AND g.baseline = m.baseline
      WHERE m.class = 'observation' AND m.item = s.ref AND m.shared_version = d.version
        AND g.epoch = d.epoch AND g.origin = s.origin AND g.source_id = s.source_id) held
   WHERE held.until > at
     AND NOT EXISTS (
       SELECT FROM conditions.peer_erasure w WHERE w.origin = s.origin
         AND conditions.peer_reading_erased(w.digests, s.feature_id, s.template, d.reading))
     AND (s.template #>> '{provenance,origin}' IS DISTINCT FROM 'derived'
          OR "conditions".peer_source_allows(s.source_id,
             CASE WHEN purpose IN ('share', 'share_derived') THEN 'share_derived' ELSE 'derive' END))
$$;
--> statement-breakpoint
-- The received situations with the columns of `situation` a reader filters by.
CREATE FUNCTION "conditions".peer_situations(at timestamptz, use text DEFAULT 'display', purpose text DEFAULT 'read')
RETURNS TABLE (ref bigint, id text, source_id text, origin text, kind text, type text,
  subtype text, domain text, geom geometry, reach geometry, severity text, validity_status text,
  valid_from timestamptz, valid_to timestamptz, expires_at timestamptz, record jsonb)
LANGUAGE sql STABLE AS $$
  SELECT p.ref, p.id, p.source_id, p.origin, p.kind, p.type, p.subtype, p.domain, p.geom, p.reach,
         p.record #>> '{severity,label}', p.record #>> '{validity,status}',
         (p.record #>> '{validity,start}')::timestamptz,
         (p.record #>> '{validity,end}')::timestamptz, p.expires_at, p.record
    FROM "conditions".peer_records(at, use, purpose) p WHERE p.class = 'situation'
$$;
--> statement-breakpoint
-- Features and offers have no effects that lie elsewhere. Their place is their reach,
-- and only that has a spatial index.
CREATE FUNCTION "conditions".peer_features(at timestamptz, use text DEFAULT 'display', purpose text DEFAULT 'read')
RETURNS TABLE (ref bigint, id text, source_id text, origin text, kind text, type text,
  domain text, geom geometry, expires_at timestamptz, record jsonb)
LANGUAGE sql STABLE AS $$
  SELECT p.ref, p.id, p.source_id, p.origin, p.kind, p.type, p.domain, p.reach, p.expires_at, p.record
    FROM "conditions".peer_records(at, use, purpose) p WHERE p.class = 'feature'
$$;
--> statement-breakpoint
CREATE FUNCTION "conditions".peer_offers(at timestamptz, use text DEFAULT 'display', purpose text DEFAULT 'read')
RETURNS TABLE (ref bigint, id text, source_id text, origin text, kind text, type text,
  domain text, geom geometry, subject_id text, valid_from timestamptz, valid_to timestamptz,
  expires_at timestamptz, record jsonb)
LANGUAGE sql STABLE AS $$
  SELECT p.ref, p.id, p.source_id, p.origin, p.kind, p.type, p.domain, p.reach, p.subject_id,
         (p.record #>> '{validity,start}')::timestamptz,
         (p.record #>> '{validity,end}')::timestamptz, p.expires_at, p.record
    FROM "conditions".peer_records(at, use, purpose) p WHERE p.class = 'offer'
$$;
--> statement-breakpoint
-- History also needs retention and the end of any advertised erasure backlog.
-- Grant a reader EXECUTE on these functions alone, never the underlying tables.
CREATE FUNCTION "conditions".peer_events(at timestamptz, use text DEFAULT 'display', purpose text DEFAULT 'read')
RETURNS SETOF "conditions".peer_event LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp AS $$
  SELECT CASE WHEN e.record ? 'relations'
           THEN jsonb_populate_record(e, jsonb_build_object('record', conditions.peer_unrelated(g.origin, e.record)))
           ELSE e END
    FROM conditions.peer_grants_in_force(at, use, purpose) g
    JOIN conditions.peer_grant h ON h.ref = g.ref AND h.controls_pending IS FALSE
    JOIN conditions.peer_event e ON e.grant_ref = g.ref AND e.epoch = g.epoch
      AND e.history_revision = h.history_revision AND e.dependency_revision IN (0, h.dependency_revision)
   WHERE conditions.peer_source_allows(g.source_id, 'keep')
     AND NOT EXISTS (
       SELECT FROM conditions.peer_erasure w WHERE w.origin = g.origin
         AND conditions.peer_event_gone(w.digests, g.origin, e.record_id, e.record))
     AND e.journalled_at >= conditions.trusted_now() - interval '37 days'
     AND (e.record #>> '{provenance,origin}' IS DISTINCT FROM 'derived'
          OR conditions.peer_source_allows(g.source_id,
             CASE WHEN purpose IN ('share', 'share_derived') THEN 'share_derived' ELSE 'derive' END))
$$;
--> statement-breakpoint
REVOKE EXECUTE ON FUNCTION "conditions".peer_events(timestamptz, text, text) FROM PUBLIC;
--> statement-breakpoint
CREATE FUNCTION "conditions".peer_event_gaps(at timestamptz, use text DEFAULT 'display', purpose text DEFAULT 'read')
RETURNS SETOF "conditions".peer_event_gap LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp AS $$
  SELECT e.* FROM conditions.peer_grants_in_force(at, use, purpose) g
    JOIN conditions.peer_grant h ON h.ref = g.ref AND h.controls_pending IS FALSE
    JOIN conditions.peer_event_gap e ON e.grant_ref = g.ref AND e.epoch = g.epoch
      AND e.history_revision = h.history_revision
   WHERE conditions.peer_source_allows(g.source_id, 'keep')
$$;
--> statement-breakpoint
REVOKE EXECUTE ON FUNCTION "conditions".peer_event_gaps(timestamptz, text, text) FROM PUBLIC;
--> statement-breakpoint
-- A received series keeps its description out of line, and its reading in a
-- narrow row whose updates find room on its page.
ALTER TABLE "conditions"."peer_series" ALTER COLUMN "template" SET STORAGE EXTERNAL;
--> statement-breakpoint
ALTER TABLE "conditions"."peer_reading" ALTER COLUMN "reading" SET STORAGE MAIN;
--> statement-breakpoint
ALTER TABLE "conditions"."peer_reading" SET (fillfactor = 65);
--> statement-breakpoint
-- The federation journal's first epoch. The timeline is filled in by the
-- federation service once it can read it.
INSERT INTO "conditions"."federation_journal" (epoch, started_at, seen_xid, timeline_id)
VALUES (gen_random_uuid(), now(), pg_snapshot_xmax(pg_current_snapshot()), NULL);
--> statement-breakpoint
-- What the ingest service sets at start from its configuration, for a service
-- that publishes before it did.
INSERT INTO "conditions"."event_publication" (record_class) VALUES ('situation');
--> statement-breakpoint
-- The same retention decision drives the poller, the volume worker and operator erasure.
CREATE FUNCTION conditions.raw_forbidden(withheld text[], retention text) RETURNS boolean
LANGUAGE sql IMMUTABLE AS $$
  SELECT withheld @> '{keep}'::text[] OR retention IS NOT DISTINCT FROM 'none'
$$;
--> statement-breakpoint
-- Restored volumes can still name sources absent from the catalogue.
CREATE FUNCTION conditions.raw_sources()
RETURNS TABLE (id text, forbidden boolean, unkept boolean, unarchived boolean)
LANGUAGE sql STABLE AS $$
  WITH sources AS (
    SELECT s.id, conditions.raw_forbidden(s.withheld, s.raw_retention) AS forbidden,
           s.raw_retention IS NOT DISTINCT FROM 'unarchived' AS working_only
      FROM conditions.source s
    UNION ALL
    SELECT n.id, false, false FROM (
      SELECT namespace AS id FROM conditions.federation_tombstone WHERE peer_instance_id = ''
      UNION SELECT source_id FROM conditions.raw_purge WHERE role = 'primary'
    ) n WHERE NOT EXISTS (SELECT 1 FROM conditions.source s WHERE s.id = n.id)
  ), policy AS (
    SELECT s.*, s.forbidden OR EXISTS (
      SELECT 1 FROM conditions.federation_tombstone e
       WHERE e.peer_instance_id = '' AND e.namespace = s.id) AS unkept FROM sources s
  )
  SELECT p.id, p.forbidden, p.unkept, p.unkept OR p.working_only FROM policy p
$$;
--> statement-breakpoint
-- Whether a heavy process may have files on a volume of its own: one ran with this
-- database, or with the one the setup was restored from (`heavyVolume`), until its
-- operator says that the volume is gone. Nobody else is asked about such a volume.
CREATE FUNCTION conditions.has_heavy_volume() RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT EXISTS (SELECT 1 FROM conditions.ingest_role_lease WHERE role = 'heavy')
      OR EXISTS (SELECT 1 FROM conditions.instance_recovery
                  WHERE report @> '{"heavyVolume": true}')
$$;
--> statement-breakpoint
-- Erasure and lift must apply the retention decision in the same transaction.
-- Federation can request this cleanup without reading or editing importer documents.
CREATE FUNCTION conditions.request_raw_purges(erased text[]) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  cleared text[];
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('conditions.raw_purge'));
  UPDATE conditions.raw_purge p SET active = false FROM conditions.raw_sources() s
   WHERE p.active AND s.id = p.source_id AND NOT s.unarchived;
  -- Approval locks order previous attempts before the cutoff, even across roles.
  WITH requested AS (
    INSERT INTO conditions.raw_purge AS p
      (source_id, role, include_cache, cache_generation, through_attempt)
    SELECT s.id, 'primary', s.unkept,
           CASE WHEN s.unkept THEN gen_random_uuid() END,
           coalesce((SELECT max(id) FROM conditions.source_poll_attempt), 0)
      FROM conditions.raw_sources() s
     WHERE s.unarchived
       AND ((s.id = ANY(erased) AND EXISTS (SELECT 1 FROM conditions.source WHERE id = s.id))
         OR EXISTS (SELECT 1 FROM conditions.raw_payload h WHERE h.source_id = s.id)
         OR EXISTS (SELECT 1 FROM conditions.source_status t WHERE t.source = s.id)
         OR EXISTS (SELECT 1 FROM conditions.source_poll_attempt a WHERE a.source = s.id)
         OR EXISTS (SELECT 1 FROM conditions.importer_checkpoint c WHERE c.source_id = s.id)
         OR EXISTS (SELECT 1 FROM conditions.bulletin_message b WHERE b.source_id = s.id)
         OR EXISTS (SELECT 1 FROM conditions.jma_download d WHERE d.source_id = s.id)
         OR EXISTS (SELECT 1 FROM conditions.source_approval a WHERE a.source_id = s.id))
     ORDER BY s.id
    ON CONFLICT (source_id, role) DO UPDATE
       SET generation = excluded.generation, active = true,
           cache_generation = coalesce(excluded.cache_generation, p.cache_generation),
           through_attempt = excluded.through_attempt,
           include_cache = excluded.include_cache, requested_at = clock_timestamp(), completed_at = NULL
     WHERE NOT p.active OR p.include_cache <> excluded.include_cache
        OR p.source_id = ANY(erased)
    RETURNING source_id, include_cache
  )
  SELECT coalesce(array_agg(source_id), '{}'::text[]) INTO cleared FROM requested WHERE include_cache;
  INSERT INTO conditions.raw_purge AS h
    (source_id, role, requested_at, generation, cache_generation, through_attempt, include_cache)
  SELECT source_id, 'heavy', requested_at, generation, cache_generation, through_attempt, include_cache
    FROM conditions.raw_purge
   WHERE role = 'primary' AND active
     AND conditions.has_heavy_volume()
   ORDER BY source_id
  ON CONFLICT (source_id, role) DO UPDATE
     SET requested_at = excluded.requested_at, generation = excluded.generation,
         cache_generation = excluded.cache_generation, through_attempt = excluded.through_attempt,
         include_cache = excluded.include_cache, completed_at = NULL, active = true
   WHERE h.generation <> excluded.generation;
  DELETE FROM conditions.jma_download d USING conditions.raw_sources() s
   WHERE s.id = d.source_id AND (s.forbidden OR s.id = ANY(cleared));
  DELETE FROM conditions.bulletin_message m USING conditions.raw_sources() s
   WHERE s.id = m.source_id AND (s.forbidden OR s.id = ANY(cleared));
  -- A record made from a message is named after it, and so is what was decided on it.
  DELETE FROM conditions.bulletin_decision b USING conditions.raw_sources() s
   WHERE s.id = b.source_id AND (s.forbidden OR s.id = ANY(cleared));
  -- An address can name the one record it is of, and the index outlives the file.
  UPDATE conditions.raw_payload SET url_key = '' WHERE source_id = ANY(erased) AND url_key <> '';
  -- A poll that failed can quote what the publisher sent, or name the record that was wrong.
  UPDATE conditions.source_poll_attempt SET error = 'removed when a record was erased'
   WHERE source = ANY(erased) AND error IS NOT NULL AND outcome <> 'superseded';
  UPDATE conditions.source_status SET last_error = 'removed when a record was erased'
   WHERE source = ANY(erased) AND last_error IS NOT NULL;
  -- Remember even a locked document. A later replacement has a new revision.
  INSERT INTO conditions.checkpoint_purge AS p (source_id, scope, revision)
  SELECT c.source_id, c.scope, c.revision
    FROM conditions.importer_checkpoint c JOIN conditions.raw_sources() s ON s.id = c.source_id
   WHERE c.documents IS NOT NULL AND (s.forbidden OR s.id = ANY(cleared))
  ON CONFLICT (source_id, scope) DO UPDATE SET revision = excluded.revision
   WHERE p.revision <> excluded.revision;
  WITH holding AS (
    SELECT c.source_id, c.scope, '"' || c.documents || '":"(?:[^"\\]|\\.)+"' AS held
      FROM conditions.importer_checkpoint c JOIN conditions.checkpoint_purge p
        USING (source_id, scope, revision)
     WHERE c.documents IS NOT NULL
       FOR UPDATE OF c SKIP LOCKED)
  UPDATE conditions.importer_checkpoint c SET
    data = convert_to(regexp_replace(convert_from(c.data, 'UTF8'), h.held,
                                     '"' || c.documents || '":""', 'g'), 'UTF8'),
    revision = c.revision + 1
   FROM holding h
  WHERE c.source_id = h.source_id AND c.scope = h.scope
    AND convert_from(c.data, 'UTF8') ~ h.held;
  DELETE FROM conditions.checkpoint_purge p
   WHERE NOT EXISTS (SELECT 1 FROM conditions.importer_checkpoint c
                      WHERE c.source_id = p.source_id AND c.scope = p.scope AND c.revision = p.revision
                        AND c.documents IS NOT NULL AND convert_from(c.data, 'UTF8') ~ ('"' || c.documents || '":"(?:[^"\\]|\\.)+"'));
END;
$$;
--> statement-breakpoint
REVOKE EXECUTE ON FUNCTION conditions.request_raw_purges(text[]) FROM PUBLIC;
--> statement-breakpoint
-- Grants the roles of OpenMapX's traffic tile, contributions and federation
-- exactly what they use, each only if it exists. The ingest service calls it
-- after every migrate, so a role created later gets its grants at the next
-- start. It runs with its caller's rights: only the owner of these objects
-- (or a superuser) can grant on them, and no other role may call it.
CREATE FUNCTION "conditions".grant_consumer_roles() RETURNS void LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  -- OpenMapX's traffic tile runs as openmapx_tiles_owner, a role OpenMapX
  -- creates that cannot log in. It reads exactly what conditions.segment_flow
  -- reads, so credentials, crowd data and everything else stay unreadable to
  -- it.
  IF EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname = 'openmapx_tiles_owner') THEN
    GRANT USAGE ON SCHEMA "conditions" TO openmapx_tiles_owner;
    GRANT SELECT (singleton, status, generation) ON "conditions"."road_graph_state" TO openmapx_tiles_owner;
    GRANT SELECT ON "conditions"."road_segment", "conditions"."segment_speed",
      "conditions"."segment_speed_publication", "conditions"."source",
      "conditions"."public_license_policy", "conditions"."instance_identity",
      "conditions"."instance_recovery" TO openmapx_tiles_owner;
    GRANT EXECUTE ON FUNCTION "conditions".segment_flow(integer, integer, integer, json),
      "conditions".segment_speeds_current(), "conditions".instance_is_held(),
      "conditions".this_database(), "conditions".flow_public_licenses(text[]),
      "conditions".flow_osm_credit()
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
  -- latest readings take the crowd's next version and journal their events.
  -- Crowd readings keep no history
  -- (every crowd-reported property keeps its latest reading only), and crowd
  -- records carry no relations. The ids of the rows it inserts are identity
  -- columns, whose defaults need no grant on their sequences.
  IF EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname = 'openconditions_contributions') THEN
    GRANT USAGE ON SCHEMA "conditions" TO openconditions_contributions;
    GRANT SELECT ON "conditions"."__drizzle_migrations", "conditions"."source",
      "conditions"."feature", "conditions"."feature_component", "conditions"."offer",
      "conditions"."feature_canonical", "conditions"."observation",
      "conditions"."observation_descriptor", "conditions"."observation_rollup_progress", "conditions"."source_status",
      "conditions"."source_poll_attempt", "conditions"."event_publication",
      "conditions"."secrets_key_check", "conditions"."instance_identity",
      "conditions"."instance_recovery", "conditions"."federation_tombstone", "conditions"."source_authority",
      "conditions"."source_endpoint", "conditions"."source_evidence" TO openconditions_contributions;
    GRANT INSERT ON "conditions"."situation_revision" TO openconditions_contributions;
    GRANT SELECT, INSERT ON "conditions"."issuer_key", "conditions"."spent_token",
      "conditions"."report_evidence", "conditions"."sub_claim", "conditions"."contributor_receipt",
      "conditions"."federation_outbox" TO openconditions_contributions;
    GRANT SELECT, DELETE ON "conditions"."record_relation" TO openconditions_contributions;
    GRANT SELECT, INSERT, DELETE ON "conditions"."report_refusal", "conditions"."situation_effect"
      TO openconditions_contributions;
    GRANT SELECT, INSERT, UPDATE ON "conditions"."reporter", "conditions"."token_quota",
      "conditions"."situation", "conditions"."source_publication", "conditions"."binding_queue"
      TO openconditions_contributions;
    GRANT SELECT, INSERT, UPDATE, DELETE ON "conditions"."block_list",
      "conditions"."observation_latest" TO openconditions_contributions;
  END IF;
  IF EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname = 'openconditions_federation') THEN
    GRANT USAGE ON SCHEMA conditions TO openconditions_federation;
    -- The schema wait sees the version only once all these grants commit.
    GRANT SELECT ON conditions.__drizzle_migrations, conditions.instance_identity,
      conditions.secrets_key_check, conditions.archive_file, conditions.source,
      conditions.source_status, conditions.source_poll_attempt, conditions.observation_rollup_progress,
      conditions.event_publication, conditions.instance_recovery, conditions.source_endpoint,
      conditions.source_evidence TO openconditions_federation;
    -- Lifting a decision preserves the withdrawal against older files.
    GRANT INSERT (namespace, target) ON conditions.archive_withdrawal TO openconditions_federation;
    GRANT EXECUTE ON FUNCTION conditions.request_raw_purges(text[]) TO openconditions_federation;
    GRANT SELECT (source_id, role, active, include_cache) ON conditions.raw_purge
      TO openconditions_federation;
    -- Starting a new epoch empties the journal.
    GRANT SELECT, INSERT, DELETE, TRUNCATE ON conditions.federation_outbox,
      conditions.federation_erasure TO openconditions_federation;
    GRANT SELECT, INSERT, UPDATE, DELETE ON conditions.federation_journal, conditions.federation_blocklist TO openconditions_federation;
    GRANT SELECT, INSERT, UPDATE ON conditions.federation_instance_key,
      conditions.federation_peer_capabilities,
      conditions.federation_tombstone, conditions.source_authority, conditions.peer_history,
      conditions.federation_settings, conditions.federation_egress TO openconditions_federation;
    GRANT SELECT, INSERT, DELETE ON conditions.federation_peer_key, conditions.federation_nonce
      TO openconditions_federation;
    -- Choosing who speaks for a source ends what was admitted to fetch it, and says so.
    GRANT SELECT (source_id, review, blocked, generation), UPDATE (blocked, generation, updated_at) ON conditions.source_approval
      TO openconditions_federation;
    GRANT UPDATE (outcome, finished_at, error) ON conditions.source_poll_attempt
      TO openconditions_federation;
    -- What it grants peers, and all it receives of them. A walk ends at the last
    -- position given out in each class, which only the sequence knows.
    GRANT SELECT, INSERT, UPDATE, DELETE ON conditions.federation_grant, conditions.peer_grant,
      conditions.peer_erasure, conditions.peer_member, conditions.peer_mark, conditions.peer_record, conditions.peer_series,
      conditions.peer_reading, conditions.peer_event, conditions.peer_event_gap
      TO openconditions_federation;
    GRANT SELECT ON conditions.situation_position_seq, conditions.feature_position_seq,
      conditions.offer_position_seq, conditions.observation_latest_series_id_seq
      TO openconditions_federation;
    -- What this instance publishes it only reads. The operator's erasure of a
    -- record of its own is what it writes: the record's end, and the canonical
    -- view and fused rows without it, crowd readings re-keyed with them. With
    -- it goes what was worked out of it, and the revision moves on, so that
    -- ingest frees the files: kept archives and raw payloads are its to write.
    GRANT SELECT, UPDATE ON conditions.situation, conditions.feature, conditions.offer
      TO openconditions_federation;
    GRANT SELECT, INSERT, UPDATE ON conditions.source_publication, conditions.binding_queue
      TO openconditions_federation;
    GRANT UPDATE (snapshot) ON conditions.situation_revision, conditions.feature_revision,
      conditions.offer_revision, conditions.federation_outbox TO openconditions_federation;
    GRANT SELECT, INSERT, DELETE ON conditions.situation_revision, conditions.feature_revision,
      conditions.offer_revision, conditions.record_relation, conditions.situation_effect,
      conditions.feature_canonical TO openconditions_federation;
    GRANT SELECT, INSERT, UPDATE, DELETE ON conditions.feature_component, conditions.feature_link,
      conditions.observation, conditions.observation_latest TO openconditions_federation;
    GRANT SELECT, INSERT ON conditions.contributor_receipt TO openconditions_federation;
    GRANT SELECT, INSERT, UPDATE (record_id, details), DELETE ON conditions.report_evidence TO openconditions_federation;
    GRANT SELECT (subject_id, subject_class), UPDATE (subject_id), DELETE ON conditions.sub_claim
      TO openconditions_federation;
    GRANT SELECT (key_id, reputation_alpha, reputation_beta, corroborated_count),
      UPDATE (reputation_alpha, reputation_beta, corroborated_count) ON conditions.reporter
      TO openconditions_federation;
    GRANT SELECT, UPDATE, DELETE ON conditions.derivation_gate TO openconditions_federation;
    GRANT SELECT, DELETE ON conditions.observation_descriptor, conditions.observation_rollup_hourly,
      conditions.observation_rollup_daily, conditions.observation_revision,
      conditions.record_binding, conditions.record_segment, conditions.sensor_segment,
      conditions.sensor_match_failure, conditions.sensor_baseline, conditions.segment_observation,
      conditions.segment_speed, conditions.segment_profile, conditions.travel_time_binding,
      conditions.travel_time_speed, conditions.report_clock TO openconditions_federation;
    GRANT DELETE ON conditions.archive_file, conditions.federation_tombstone,
      conditions.binding_queue TO openconditions_federation;
    GRANT SELECT, INSERT (id, revision, restricted_revision),
      UPDATE (revision, restricted_revision, updated_at) ON conditions.instance_state
      TO openconditions_federation;
  END IF;
END;
$$;
--> statement-breakpoint
REVOKE EXECUTE ON FUNCTION "conditions".grant_consumer_roles() FROM PUBLIC;
