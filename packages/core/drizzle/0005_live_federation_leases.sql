-- Ingest may keep running after the federation service stops pruning leases.
CREATE OR REPLACE FUNCTION "conditions".federation_wants(cls text) RETURNS boolean AS $$
  SELECT EXISTS (
    SELECT 1 FROM "conditions"."federation_subscription" s
    WHERE s.expires_at > statement_timestamp()
      AND (NOT (s.filter ? 'classes') OR s.filter -> 'classes' ? cls))
$$ LANGUAGE sql STABLE;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION "conditions".federation_observation_capture() RETURNS trigger AS $$
DECLARE
  rec jsonb;
BEGIN
  -- Cheapest first: the template is out of line, and a flow poll updates a
  -- hundred thousand rows no subscription asks for.
  IF NEW.source_id IN ('@fused', '@fused-public', 'crowd')
     OR NOT EXISTS (
       SELECT 1 FROM "conditions"."federation_subscription" s
       WHERE s.expires_at > statement_timestamp()
         AND s.filter -> 'properties' ? NEW.property
         AND (NOT (s.filter ? 'classes') OR s.filter -> 'classes' ? 'observation')) THEN
    RETURN NULL;
  END IF;
  IF TG_OP = 'UPDATE' AND OLD.reading = NEW.reading AND OLD.template_hash = NEW.template_hash THEN
    RETURN NULL;
  END IF;
  IF NOT "conditions".federation_may_carry(NEW.template, NEW.access_mode, NEW.source_id) THEN
    RETURN NULL;
  END IF;
  rec := "conditions".observation_record(NEW.template, NEW.reading);
  INSERT INTO "conditions"."federation_outbox"
    (operation, record_class, record_id, canonical_id, kind, domain, property, snapshot)
  VALUES (
    CASE TG_OP WHEN 'INSERT' THEN 'create' ELSE 'update' END,
    'observation', rec ->> 'id', rec ->> 'canonicalId', 'observation',
    rec ->> 'domain', NEW.property, rec);
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;
