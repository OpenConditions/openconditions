-- Old snaps could pick either direction of a two-way road. Retire only derived
-- data. Site readings, history, baselines and non-sensor observations survive.
DELETE FROM conditions.segment_profile p USING conditions.sensor_segment s
WHERE p.segment_id = s.segment_id;
--> statement-breakpoint
DELETE FROM conditions.segment_speed WHERE source_tier = 'sensor' OR is_estimated
OR segment_id IN (SELECT segment_id FROM conditions.segment_observation WHERE source_tier = 'sensor');
--> statement-breakpoint
DELETE FROM conditions.segment_observation WHERE source_tier = 'sensor';
--> statement-breakpoint
DELETE FROM conditions.sensor_segment;
--> statement-breakpoint
ALTER TABLE conditions.sensor_segment DROP CONSTRAINT sensor_segment_pkey;
--> statement-breakpoint
ALTER TABLE conditions.sensor_segment ADD CONSTRAINT sensor_segment_pkey PRIMARY KEY(subject_key, segment_id);
--> statement-breakpoint
ALTER TABLE conditions.sensor_segment ADD COLUMN location_hash text;
