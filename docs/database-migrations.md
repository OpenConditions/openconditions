---
title: Prepare and migrate PostgreSQL
description: Set up PostGIS and service logins, check migration status and grants, and size the connection pools.
---

# Prepare and migrate PostgreSQL

[OpenMapX](openmapx.md) provisions its own database. [Compose](compose.md) runs setup for bundled PostGIS and provides a one-off command for an external database. If you run the services yourself, prepare a database before the first start. For an existing installation, see [upgrades and rollback](backup-restore-upgrade.md#upgrading).

## Preparing a standalone database

Use an existing database on PostgreSQL 16 or later with PostGIS 3 or later available. Bootstrap can install PostGIS in `public` or use the existing extension schema. It sets up login roles and an empty `conditions` schema. Ingest creates the tables on startup.

**For a restore, stop after preparation.** [Restore the dump](backup-restore-upgrade.md#2-restore-the-dump-and-compare-counts) before starting ingest. Use the same PostGIS schema and all grantee roles present in the backup.

### Check the server and roles

Use a dedicated cluster or check its existing roles. PostgreSQL shares roles and passwords across databases. Ingest grants access to every service role it recognizes, including ones you omit from bootstrap.

- The administrator needs `CREATEROLE`, permission to create the schema, rights to manage any existing service roles and permission to grant access to the PostGIS schema. On a managed server, ask the provider to install PostGIS if the administrator cannot.
- Use separate service logins. Bootstrap refuses administrative attributes and direct or indirect membership in an administrative role, a predefined `pg_*` role or another service role. It ignores implicit `pg_database_owner` membership and leaves ownership of the database alone.
- The owner of `conditions` must be `openconditions_ingest`. It needs no database-wide `CREATE` privilege once the schema exists. Each service needs `conditions` followed by the PostGIS schema in its search path. Bootstrap configures new logins and refuses conflicting settings. Only trusted roles should be able to create objects on that path.

### Supply the connections

Write each URL to a separate protected file. For a container, allow the image user (UID 1001) to read it. Give the setup command all necessary files and each running service only its own connection as `DATABASE_URL_FILE`.

| Bootstrap variable                               | Login                                                                |
| ------------------------------------------------ | -------------------------------------------------------------------- |
| `OPENCONDITIONS_ADMIN_DATABASE_URL_FILE`         | Administrator, separate from every service. Required for setup only. |
| `DATABASE_URL_FILE`                              | `openconditions_ingest`, required.                                   |
| `OPENCONDITIONS_CONTRIBUTIONS_DATABASE_URL_FILE` | `openconditions_contributions`, for crowd reports.                   |
| `OPENCONDITIONS_FEDERATION_DATABASE_URL_FILE`    | `openconditions_federation`, for peer exchange.                      |

Use the same host, port and database in every URL, for example `postgres://openconditions_ingest:REPLACE_ME@db.example.org:5432/openconditions`. Include username and password, percent-encode special characters and use printable ASCII service passwords. Only `sslmode` and `application_name` are accepted query parameters. Omit `application_name` for rolling deployments. Use a direct connection that preserves the PostgreSQL session for locks.

### Run setup and check grants

The 0.12.0 image lacks the bootstrap command. In a [built checkout](getting-started.md#build-the-service), run the following in a private setup shell. Adjust the paths, export any optional connection file variables above and clear conflicting variables without the `_FILE` suffix. Nonempty values override files.

```bash
export DATABASE_URL_FILE=/run/secrets/ingest-database-url
OPENCONDITIONS_ADMIN_DATABASE_URL_FILE=/run/secrets/admin-database-url \
  pnpm --filter @openconditions/ingest bootstrap
```

An image that includes the command can run `node dist/bootstrap.js` with the same settings. Expect `is prepared` and a list of pending migrations or grants, or `is ready` if the database is up to date.

For a new installation, [configure ingest](configuration.md) and start the primary with `OPENCONDITIONS_INGEST_HANDOVER_MS=0`. Restart it the same way after adding or recreating a service role. Once `GET /status` succeeds, check the supplied logins and grants from the setup shell without the administrator URL.

```bash
pnpm --filter @openconditions/ingest bootstrap --check
```

Expect `is ready` before starting contributions or federation. The check changes no data. It requires the migration version in this build and the grants for each supplied login.

### If setup fails

Bootstrap checks existing logins before applying administrative changes in one transaction. If a password differs, correct the URL. Existing roles must already be able to connect. Use `--reset-password <role>` only to change a configured service password **everywhere that role is used**. Protect server logs, which can include SCRAM verifiers.

A connection failure during the checks after commit can leave prepared roles and a schema in place. Correct the reported problem and rerun setup. Leave the schema intact. A newer migration journal needs a newer image.

## Who migrates

In normal operation both ingest processes claim their work before migrating. Under an advisory lock, ingest checks for PostGIS, creates `conditions` if absent and applies pending migrations together in one transaction. A failure during migration rolls back that transaction. Ingest then refreshes grants separately. Check the journal even if startup failed. Migrations run without statement or lock timeouts. If startup stalls, check for blocking database sessions.

```sql
SELECT max(created_at) FROM conditions.__drizzle_migrations;
```

Compare the result with the last `when` in the build's `dist/drizzle/meta/_journal.json`.

- [Rolling handover](ingest.md#rolling-deployments) requires an exact match and skips both migrations and grants. To change the schema, stop all services and start the new primary with handover disabled.
- Contributions and federation wait for at least that timestamp. They check every two seconds until `OPENCONDITIONS_SCHEMA_WAIT_TIMEOUT_MS` (default `300000`, five minutes). A missing schema, journal or read grant looks like a pending migration. If a service times out, check the primary's logs and the service role's `USAGE` on `conditions` and `SELECT` on the journal. Keep all services on the same release even when this version check passes.

### Database roles and grants

After migrations, the schema owner calls `conditions.grant_consumer_roles()` with its own privileges. OpenMapX provisions roles for approved services, including optional ones, and sets `search_path` to `conditions, extensions`.

| Role                           | Access                                                                                                                                                                           |
| ------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `openconditions_ingest`        | Both ingest processes own the schema through this login. They migrate, manage partitions and refresh grants.                                                                     |
| `openconditions_contributions` | Works with reporters, blocks, votes, evidence, issuer keys, tokens and affected records. Capture triggers need subscriptions and the outbox. The ingest sweep deletes reporters. |
| `openconditions_federation`    | Reads sources and the archive index, stores keys and peer state, admits records and evidence, and maintains the journal. Only the outbox can be truncated for an epoch change.   |
| `openmapx_tiles_owner`         | OpenMapX role without login. Reads traffic tile inputs, licence policy and the functions the tile needs. No access to credentials or crowd reports.                              |

Contributions and federation also read the migration journal and the [instance ID and key checks](identity.md). For individual permissions, see the [grants checked by bootstrap](https://github.com/OpenConditions/openconditions/blob/main/services/ingest/src/ops/consumer-grants.ts).

## Connection budget

OpenMapX limits each extension role to 20 connections. The primary can use 10 and a [second ingest process](ingest.md#a-second-ingest-process) another 5. Allow one more for a migration and one per operator command. These are maximums. Run one command at a time under load and allow for extra processes during handover.

| Ingest pool                         | Primary | Second process | Statement / lock / idle transaction timeout   |
| ----------------------------------- | ------: | -------------: | --------------------------------------------- |
| `openconditions-ingest-writer`      |       4 |              3 | 5 min / 1 min / 10 min                        |
| `openconditions-ingest-api`         |       3 |              0 | 20 s / 5 s / 1 min                            |
| `openconditions-ingest-maintenance` |       2 |              1 | 1 h / 5 s / 15 min                            |
| `openconditions-ingest-claims`      |       1 |              1 | Holds a session for the life of each process. |

A poll that hits a database timeout reports `db_timeout:` and retries on its next scheduled run. PostgreSQL lock contention during hourly partition maintenance defers that work until the next run. At startup, ingest retries partition creation up to five times before giving up.

Unused pool connections close after 30 seconds, except the claims connection. Federation has its own role with two connections for requests and scheduled work, one for its process lock and one per administrator command. Contributions uses a separate login.

If PostgreSQL reports `too many connections for role`, check `pg_stat_activity` by user and application name before increasing limits. Standalone deployments can set `OPENCONDITIONS_DB_WRITER_MAX`, `OPENCONDITIONS_DB_API_MAX` and `OPENCONDITIONS_DB_MAINTENANCE_MAX` to positive integers for ingest, and `OPENCONDITIONS_DB_POOL_MAX` for federation's request pool. OpenMapX does not expose these settings.

## Upgrade constraints

### The baseline

Databases from before 0.9.0 have no in-place upgrade path. Preserve the old database and start with a fresh one. For 0.9.0 and later, keep the existing schema and follow [the upgrade order](backup-restore-upgrade.md#upgrading).

### Validating the federation outbox

Migration 0008 requires an object snapshot and no tombstone reason for a create or update. A delete needs a SQL null snapshot and a tombstone reason. If validation fails, compare the affected entries with the original records before retrying. Do not truncate the outbox or reset the migration journal.

### Upgrading observation keys and public fusion

Compare the [migration journal](#who-migrates) with the `when` for `0009_feature_keys_and_fusion_refresh` in the target build. If the database is behind that entry, coordinate with peers that validate observation IDs. Older readers can reject new IDs for features containing `#`. Before upgrading, save the following list privately and [back up the database](backup-restore-upgrade.md#backing-up). Stop all old writers before running the migration.

```sql
SELECT series_id, feature_id, component_key, subject_key
FROM conditions.observation_latest
WHERE subject_kind = 'feature' AND feature_id LIKE '%#%';
```

The old key for feature `A#B` could also mean component `B` of feature `A`. [Migration 0009](https://github.com/OpenConditions/openconditions/blob/main/packages/core/drizzle/0009_feature_keys_and_fusion_refresh.sql) uses the stored fields to distinguish them. It keeps numeric series IDs and previously issued record IDs. It cannot separate readings already combined in one history.

### Verify migration 0009

1. After primary ingest starts, check the journal again and repeat the query. Affected series should keep their IDs and have keys starting with `feature-v2:`. Compare suspect [histories](storage.md#observations) with the provider's records.
2. Check the primary log. If it reports `fusions outdated`, wait for `fusion refresh done`. This job runs in the background even after `GET /status` is healthy. If it fails or stops, fix the cause and restart the primary to resume. No message is expected when there are no features to refresh.
3. Check a known public reading with [`GET /observations/latest?canonical=1`](api.md#find-facilities-and-readings). A [combined reading](storage.md#read-api) stays hidden until the refresh identifies an eligible public location source. It can remain absent if none qualifies.

### Rebuilding traffic speeds after migration 0010

Stop old ingest writers before applying [migration 0010](https://github.com/OpenConditions/openconditions/blob/main/packages/core/drizzle/0010_directional_sensor_segments.sql). A measurement site can now match several directed segments. The migration clears old matches and the speeds and profiles that depended on them. Site readings, history and free-flow baselines remain available.

After the flow sources have polled, run the [scheduled road graph rebuild](routing.md#import-a-road-graph). Check the matched count in the primary ingest log. The speed job runs every five minutes. [Inspect a known segment](speed-coverage.md#inspect-a-segment) after the next refresh.

The default weekly profile job runs before the graph rebuild. To restore profiles sooner, set [`SEGMENT_PROFILE_CRON`](configuration.md#roads-and-crowd-reports) to an upcoming UTC time after the rebuild, restart primary ingest and check the log for `segment profiles: upserted`. Restore the usual schedule and restart primary ingest.

## Changing the schema

Keep shipped migrations unchanged. Edit the [schema code](https://github.com/OpenConditions/openconditions/tree/main/packages/core/src/db) for tables, columns, defaults, constraints, indexes and keys. Run `pnpm --filter @openconditions/core db:generate`. For objects Drizzle cannot express, such as triggers or partitioned tables, run `pnpm --filter @openconditions/core db:generate --custom --name <name>` and write SQL in the new migration.

Use identity columns generated by default for IDs and `CHECK` constraints for closed sets. Name constraints and indexes `<table>_pkey`, `<table>_<columns>_key`, `<table>_<column>_fkey`, `<table>_<columns>_idx` or `<table>_<what>_check`. Use explicit `foreignKey({ name })` and `primaryKey({ name })` declarations. For expression indexes, nontrivial predicates, different collations or names longer than 63 characters, describe the purpose between the table prefix and kind suffix. See [schema convention checks](https://github.com/OpenConditions/openconditions/blob/main/services/ingest/src/__tests__/baseline-schema.integration.test.ts).

### Drift gate

Commit the migration, snapshot and journal together. Run `pnpm check:migrations` on a committed tree. It runs Drizzle's check and generate commands and verifies that [the migrations directory](https://github.com/OpenConditions/openconditions/tree/main/packages/core/drizzle) stays clean. If it fails, check for missing migrations, schema load errors, pending rename questions and uncommitted changes. A zero exit code from Drizzle alone can miss those failures.
