import type postgres from "postgres";

/** Each privilege a role holds in the schema conditions, as `<kind> <object> <privilege>`. */
export async function privileges(sql: postgres.Sql, role: string): Promise<string[]> {
  const rows = await sql<{ grant: string }[]>`
    SELECT concat_ws(' ', kind, name, privilege) AS grant FROM (
      SELECT 'schema' AS kind, n.nspname::text AS name, a.privilege_type AS privilege, a.grantee
        FROM pg_namespace n CROSS JOIN LATERAL aclexplode(n.nspacl) a
        WHERE n.nspname = 'conditions'
      UNION ALL
      SELECT CASE c.relkind WHEN 'S' THEN 'sequence' ELSE 'table' END, c.relname::text,
             a.privilege_type, a.grantee
        FROM pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) a
        WHERE c.relnamespace = 'conditions'::regnamespace
      UNION ALL
      SELECT 'column', c.relname || '.' || att.attname, a.privilege_type, a.grantee
        FROM pg_attribute att JOIN pg_class c ON c.oid = att.attrelid
        CROSS JOIN LATERAL aclexplode(att.attacl) a
        WHERE c.relnamespace = 'conditions'::regnamespace
      UNION ALL
      SELECT 'function', p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')',
             a.privilege_type, a.grantee
        FROM pg_proc p CROSS JOIN LATERAL aclexplode(p.proacl) a
        WHERE p.pronamespace = 'conditions'::regnamespace
    ) granted
    WHERE grantee = (SELECT oid FROM pg_roles WHERE rolname = ${role})`;
  return rows.map((r) => r.grant).sort();
}

/** What contributions-api's queries use; its flows test runs them with only these. */
export const CONTRIBUTIONS_GRANTS = [
  // No grant on a sequence: an identity column's default takes its next
  // value with the INSERT privilege on the table alone.
  "schema conditions USAGE",
  ...[
    "__drizzle_migrations",
    "feature",
    "feature_canonical",
    "feature_component",
    "event_publication",
    "instance_identity",
    "instance_recovery",
    "federation_tombstone",
    "observation",
    "observation_descriptor",
    "observation_rollup_progress",
    "offer",
    "secrets_key_check",
    "source",
    "source_authority",
    "source_evidence",
    "source_poll_attempt",
    "source_status",
  ].map((table) => `table ${table} SELECT`),
  "table situation_revision INSERT",
  ...[
    "contributor_receipt",
    "federation_outbox",
    "issuer_key",
    "report_evidence",
    "spent_token",
    "sub_claim",
  ].flatMap((table) => [`table ${table} INSERT`, `table ${table} SELECT`]),
  "table record_relation DELETE",
  "table record_relation SELECT",
  ...["report_refusal", "situation_effect"].flatMap((table) =>
    ["DELETE", "INSERT", "SELECT"].map((p) => `table ${table} ${p}`),
  ),
  ...["binding_queue", "reporter", "situation", "source_publication", "token_quota"].flatMap(
    (table) => ["INSERT", "SELECT", "UPDATE"].map((p) => `table ${table} ${p}`),
  ),
  ...["block_list", "observation_latest"].flatMap((table) =>
    ["DELETE", "INSERT", "SELECT", "UPDATE"].map((p) => `table ${table} ${p}`),
  ),
].sort();

export const FEDERATION_GRANTS = [
  "schema conditions USAGE",
  ...[
    "__drizzle_migrations",
    "instance_identity",
    "instance_recovery",
    "secrets_key_check",
    "source",
    "source_status",
    "source_poll_attempt",
    "observation_rollup_progress",
    "event_publication",
    "source_evidence",
  ].map((table) => `table ${table} SELECT`),
  // Where the publisher's walks end: the last position each class gave out.
  ...["situation", "feature", "offer"].map((cls) => `sequence ${cls}_position_seq SELECT`),
  "sequence observation_latest_series_id_seq SELECT",
  ...[
    "federation_journal",
    "federation_journal_offer",
    "federation_subscription",
    "federation_blocklist",
    "federation_grant",
    "peer_grant",
    "peer_erasure",
    "peer_member",
    "peer_mark",
    "peer_record",
    "peer_series",
    "peer_reading",
    "peer_event",
    "peer_event_gap",
    "feature_component",
    "feature_link",
    "observation",
    "observation_latest",
    "federation_tombstone",
    "binding_queue",
  ].flatMap((table) => ["SELECT", "INSERT", "UPDATE", "DELETE"].map((p) => `table ${table} ${p}`)),
  ...[
    "federation_egress",
    "federation_instance_key",
    "federation_peer_capabilities",
    "federation_peer_health",
    "federation_settings",
    "peer_history",
    "peer_push_reset",
    "source_authority",
    "source_publication",
  ].flatMap((table) => ["SELECT", "INSERT", "UPDATE"].map((p) => `table ${table} ${p}`)),
  // What was worked out of an erased record goes with it, and ingest is told to free its files.
  "column archive_withdrawal.namespace INSERT",
  "column archive_withdrawal.target INSERT",
  "function request_raw_purges(erased text[]) EXECUTE",
  ...["source_id", "role", "active", "include_cache"].map(
    (column) => `column raw_purge.${column} SELECT`,
  ),
  ...[
    "archive_file",
    "observation_descriptor",
    "observation_rollup_hourly",
    "observation_rollup_daily",
    "observation_revision",
    "record_binding",
    "record_segment",
    "sensor_segment",
    "sensor_match_failure",
    "sensor_baseline",
    "segment_observation",
    "segment_speed",
    "segment_profile",
    "travel_time_binding",
    "travel_time_speed",
  ].flatMap((table) => ["SELECT", "DELETE"].map((p) => `table ${table} ${p}`)),
  ...["SELECT", "UPDATE", "DELETE"].map((p) => `table derivation_gate ${p}`),
  "table instance_state SELECT",
  ...["id", "revision", "restricted_revision"].map(
    (column) => `column instance_state.${column} INSERT`,
  ),
  ...["revision", "restricted_revision", "updated_at"].map(
    (column) => `column instance_state.${column} UPDATE`,
  ),
  // The operator's erasure ends a record; the service writes none.
  ...["situation", "feature", "offer"].flatMap((table) =>
    ["SELECT", "UPDATE"].map((p) => `table ${table} ${p}`),
  ),
  ...[
    "federation_outbox",
    "federation_erasure",
    "federation_nonce",
    "federation_peer_key",
    "situation_revision",
    "feature_revision",
    "offer_revision",
    "record_relation",
    "situation_effect",
    "feature_canonical",
    "report_evidence",
  ].flatMap((table) => ["SELECT", "INSERT", "DELETE"].map((p) => `table ${table} ${p}`)),
  "table federation_outbox TRUNCATE",
  ...["federation_outbox", "situation_revision", "feature_revision", "offer_revision"].map(
    (table) => `column ${table}.snapshot UPDATE`,
  ),
  "table federation_erasure TRUNCATE",
  // The choice of who speaks for a source ends the work admitted to fetch it.
  ...[
    "source_id SELECT",
    "review SELECT",
    "blocked SELECT",
    "blocked UPDATE",
    "generation SELECT",
    "generation UPDATE",
    "updated_at UPDATE",
  ].map((p) => `column source_approval.${p}`),
  ...["outcome", "finished_at", "error"].map(
    (column) => `column source_poll_attempt.${column} UPDATE`,
  ),
  "table contributor_receipt SELECT",
  "table contributor_receipt INSERT",
  "column report_evidence.record_id UPDATE",
  "table sub_claim DELETE",
  "column sub_claim.subject_id SELECT",
  "column sub_claim.subject_class SELECT",
  "column sub_claim.subject_id UPDATE",
  "column reporter.key_id SELECT",
  ...["reputation_alpha", "reputation_beta", "corroborated_count"].flatMap((column) =>
    ["SELECT", "UPDATE"].map((p) => `column reporter.${column} ${p}`),
  ),
].sort();
