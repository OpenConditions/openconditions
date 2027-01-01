-- PostgreSQL 18. Run with psql -X -v ON_ERROR_STOP=1 -qAt -f snapshot.sql.
-- Store stdout outside the database at each end of a measurement window.
-- These counters are cumulative. Do not reset them between snapshots.
BEGIN READ ONLY;
SET LOCAL statement_timeout = '15s';
SET LOCAL lock_timeout = '1s';

SELECT jsonb_build_object('kind', 'identity', 'at', clock_timestamp(),
  'database', current_database(), 'server_version', current_setting('server_version'),
  'postmaster_start', pg_postmaster_start_time(), 'database_stats_reset', stats_reset)
FROM pg_stat_database WHERE datname = current_database();

SELECT jsonb_build_object('kind', 'wal', 'at', clock_timestamp(), 'stats', to_jsonb(w))
FROM pg_stat_wal w;

SELECT jsonb_build_object('kind', 'checkpointer', 'at', clock_timestamp(), 'stats', to_jsonb(c))
FROM pg_stat_checkpointer c;

SELECT jsonb_build_object('kind', 'io', 'at', clock_timestamp(), 'stats', to_jsonb(i))
FROM pg_stat_io i;

SELECT jsonb_build_object('kind', 'table', 'at', clock_timestamp(),
  'schema', schemaname, 'table', relname, 'oid', relid,
  'inserts', n_tup_ins, 'updates', n_tup_upd, 'hot_updates', n_tup_hot_upd,
  'deletes', n_tup_del, 'live_estimate', n_live_tup, 'dead_estimate', n_dead_tup,
  'autovacuum_count', autovacuum_count, 'autoanalyze_count', autoanalyze_count)
FROM pg_stat_user_tables WHERE schemaname = 'conditions' ORDER BY relname;

-- Other schemas share the same cluster-wide WAL counter.
SELECT jsonb_build_object('kind', 'other_schema_activity', 'at', clock_timestamp(),
  'schema', schemaname, 'inserts', sum(n_tup_ins), 'updates', sum(n_tup_upd),
  'deletes', sum(n_tup_del))
FROM pg_stat_user_tables WHERE schemaname <> 'conditions' GROUP BY schemaname;

SELECT jsonb_build_object('kind', 'setting', 'name', name, 'setting', setting, 'unit', unit)
FROM pg_settings WHERE name IN ('shared_buffers', 'max_wal_size', 'checkpoint_timeout',
  'checkpoint_completion_target', 'wal_compression', 'full_page_writes',
  'synchronous_commit', 'wal_level', 'track_wal_io_timing', 'block_size');

SELECT jsonb_build_object('kind', 'extension', 'name', extname, 'version', extversion)
FROM pg_extension WHERE extname IN ('pg_stat_statements', 'pg_stat_kcache');

-- What the instance was set to do: windows of different selections measure different work.
SELECT jsonb_build_object('kind', 'selection', 'release', i.release, 'revision', i.revision,
  'feeds', COALESCE((SELECT jsonb_object_agg(f.source_id, jsonb_build_object('role', f.role,
    'paused', f.paused, 'cadence', f.cadence, 'options', f.options))
    FROM conditions.feed_setting f), '{}'::jsonb))
FROM conditions.instance_state i;

SELECT jsonb_build_object('kind', 'size', 'at', clock_timestamp(),
  'database', pg_database_size(current_database()),
  'tables', (SELECT jsonb_object_agg(c.relname, pg_total_relation_size(c.oid))
    FROM pg_class c WHERE c.relnamespace = 'conditions'::regnamespace AND c.relkind = 'r'));

-- The series each output keeps, by property and whether a lane or another part has them.
SELECT jsonb_build_object('kind', 'series', 'source', source_id, 'property', property,
  'component', component_key IS NOT NULL, 'series', count(*))
FROM conditions.observation_latest GROUP BY source_id, property, component_key IS NOT NULL
ORDER BY source_id, property, component_key IS NOT NULL;

-- Publication counters describe application work, not physical row updates.
SELECT jsonb_build_object('kind', 'source', 'source', source,
  'last_success', last_success_at, 'last_publication', last_publication_at,
  'outcome', last_outcome, 'reported_inserted', last_inserted,
  'reported_updated', last_updated, 'reported_deleted', last_deleted,
  'reported_rejected', last_rejected)
FROM conditions.source_status ORDER BY source;
COMMIT;
