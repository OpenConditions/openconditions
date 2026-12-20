# Crowd reports and upgrades

Enrollment accepts public P-256 keys and rejects private keys. Browser exports still work. Ingest removes extra members from stored reporter keys on upgrade, preserving reporter IDs, reputation and block status. Older backups can still contain the submitted fields. The server ignores the legacy `proof.accountAgeDays` field and derives tenure from first enrollment.

Ingest also builds a partial index for the review queue. Allow time for the index build on large installations, as writes to situations wait for the migration to finish.

Only situations can be flagged for review. An observation flag now returns HTTP 422 with `unsupported_record_class`. Confirm and negate still work. The existing sweep removes old observation evidence and votes, including earlier flags, after a reading is superseded or expires. The [history setting and replay limits](../storage.md) apply even to active reporters.

For managed local installations, contributions and federation require healthy primary ingest. For remote-only installations, skip both primary ingest and contributions during preview and installation. Standalone roles are unchanged.

Before retiring a heavy-ingest volume, review the [recovery steps](../../services/ingest/README.md#a-second-ingest-process). The primary image includes `node dist/raw.js forget-missing`. Preserve the [federation registry cache](../federation-onboarding.md#restoring-or-moving-the-database) separately from database backups.
