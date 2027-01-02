# Upgrading federation and record IDs

**This note is about 0.9.0 to 0.12.0.** Later releases need [an empty database](first-beta.md).

Keep the existing database when updating from OpenConditions 0.9.0 through 0.11.0. Ingest runs the pending migrations at startup. No rebuild or manual schema change is required.

Migration `0004_record_erasure` deletes the old 30-day erasure facts in `conditions.federation_tombstone` once. Their canonical hashes omit the record class, so they cannot be converted to the new key. This clears the old protection against late deliveries before the first peering. It leaves the tombstones on the records themselves intact. New facts identify the erasing peer and a digest of the full record ID. Migration `0005_live_federation_leases` updates the capture functions in place. Existing subscriptions and journal entries survive. Expired subscriptions no longer request new captures.

If federation is enabled, remove conflicting `protocolVersion` or `protocolVersions` settings from the actor capabilities. The build advertises 0.3. Check the [public base URL and peer pins](../federation-onboarding.md) before connecting a peer.

## Check changed IDs after ingest

The next publication that processes an affected record writes its new ID and references. This affects raw local IDs containing a literal percent sign, revisioned IDs longer than 512 UTF-8 bytes and charging tariff IDs that previously used character replacement or collision suffixes. Refresh cached links from the new publication. Existing history and votes stay with their original keys. An old tariff key can now identify a different tariff, so compare the original station and tariff IDs before matching records.

A [complete snapshot](../storage.md#revisions-and-lifecycle) for a class withdraws missing local IDs for that class. A partial snapshot or an unchanged response does not. The sweep expires bulk records at their freshness expiry and removes expired on-demand records. A validity end alone does not retire a row.

Before enabling peers, check for old live situations, features and offers, especially IDs over 512 bytes that can block state paging. On a continuously polling partial feed, any of these classes can retain a duplicate indefinitely without a freshness expiry or explicit withdrawal. Prefer a genuinely complete publication for the affected class. If the feed cannot supply one, have a maintainer verify each obsolete local ID against the source, native provenance and current publication. Withdraw only those IDs under the source lock using `tombstoneRecords` with reason `withdrawn` and refresh the canonical view for changed features. There is no bulk rename step. Never treat a partial feed as complete or delete rows by an ID pattern.
