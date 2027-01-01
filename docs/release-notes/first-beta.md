# Start the first beta with an empty database

This release replaces the database layout, the way feeds are selected and the federation protocol. It upgrades no installation of 0.12.0 or earlier. With an older database ingest stops at start with `unsupported migration history in conditions` and leaves the database as it was.

1. Keep a backup of the old database if you still need its records. They can't be imported.
2. Create an empty database and [prepare it](../database-migrations.md#preparing-a-standalone-database). You can keep the [instance ID and secrets key](../identity.md).
3. Start ingest, then [approve the feeds](feed-approval.md) you want. Nothing is polled before.
4. [Enter provider credentials](managed-credentials-recovery.md), or keep providing them as variables.
5. If you federate, update both sides and [add the peers again](../federation-onboarding.md).

- Each provider format is read by an importer, a separate process without network access. Importers need Linux 5.9 or later in the container host. Running ingest directly on macOS works for development, except for DATEX II traffic measurements, whose importer runs on Linux only.
- The second ingest process has the role `heavy`. [Assign its feeds](../ingest.md#assign-the-feeds) with the `instance` command.
- Federation uses protocol 0.4. Peers read current data and events under signed grants. Peers on 0.3 are refused.
- You choose [which outputs of a feed to keep](../capacity.md) and can declare limits for the database, writes and downloads. Without a database limit, nothing stops ingest before the disk is full.
- The `/feeds/status` outcome `held` means that the instance has no room for a poll.
