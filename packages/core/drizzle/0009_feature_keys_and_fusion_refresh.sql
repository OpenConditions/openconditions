-- A feature ID can itself contain the component delimiter. Use the UTF-8
-- byte length to distinguish such IDs, keeping the series and all issued
-- record IDs intact. An already conflated history cannot be split here.
WITH remapped AS (
  UPDATE conditions.observation_latest
     SET subject_key = 'feature-v2:' || octet_length(convert_to(feature_id, 'UTF8')) || ':'
                       || feature_id || coalesce('#' || component_key, '')
   WHERE subject_kind = 'feature' AND feature_id LIKE '%#%'
     AND subject_key = 'feature:' || feature_id || coalesce('#' || component_key, '')
  RETURNING feature_id, component_key, subject_key
), sites AS (
  -- Baselines and segment bindings belong only to whole sites. Never
  -- infer a site from a component key, even if the old strings coincide.
  SELECT DISTINCT 'feature:' || feature_id AS old_key, subject_key AS new_key
    FROM remapped WHERE component_key IS NULL
), baselines AS (
  UPDATE conditions.sensor_baseline b SET subject_key = s.new_key
    FROM sites s WHERE b.subject_key = s.old_key
)
UPDATE conditions.sensor_segment m SET subject_key = s.new_key
  FROM sites s WHERE m.subject_key = s.old_key;
--> statement-breakpoint
-- Existing fusions have no location source. Public reads withhold them
-- until the boot refresh records it. Leave the other basis fields intact.
UPDATE conditions.source SET fusion_licenses = NULL WHERE fusion_licenses IS NOT NULL;
