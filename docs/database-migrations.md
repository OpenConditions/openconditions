---
title: Prepare and migrate PostgreSQL
description: Set up PostGIS and service logins, check migration status and grants, and size the connection pools.
---

# Prepare and migrate PostgreSQL

[OpenMapX](openmapx.md) provisions its own database. [Compose](compose.md) runs setup for bundled PostGIS and provides a one-off command for an external database. If you run the services yourself, prepare a database before the first start. For an existing installation, see [upgrades](backup-restore-upgrade.md#upgrading) and [databases of earlier releases](#databases-of-earlier-releases).

## Preparing a standalone database

Use an existing database on PostgreSQL 16 or later with PostGIS 3 or later available. Bootstrap can install PostGIS in `public` or use the existing extension schema. It sets up login roles and an empty `conditions` schema. Ingest creates the tables on startup.

**For a restore, stop after preparation.** [Restore the dump](backup-restore-upgrade.md#2-restore-the-dump-and-compare-counts) or [the setup](backup-restore-upgrade.md#restore-the-setup) before starting ingest. For a dump, use the same PostGIS schema and all grantee roles present in the backup.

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

On first start, the primary checks for PostGIS and initializes an empty `conditions` schema in one transaction under a database lock. Start it with rolling handover disabled. Wait for a healthy `GET /status` before starting the heavy worker. The worker verifies the schema, instance ID and secrets key. It cannot initialize them.

On an existing installation, both processes check every migration timestamp and SQL digest before taking a role. A normal primary start also refreshes grants. If the schema needs a supported change, [stop and drain all clients and run the migration](backup-restore-upgrade.md#upgrading). Lock waits time out after ten seconds. Check for blocking sessions before retrying.

To check the last applied timestamp, run

```sql
SELECT max(created_at) FROM conditions.__drizzle_migrations;
```

Compare the result with the last `when` in the build's `dist/drizzle/meta/_journal.json`.

- [Rolling handover](ingest.md#rolling-deployments) requires an exact match and skips grant refreshes. The standby checks the schema again when it takes over.
- Contributions and federation wait for at least that timestamp. They check every two seconds until `OPENCONDITIONS_SCHEMA_WAIT_TIMEOUT_MS` (default `300000`, five minutes). A missing schema, journal or read grant looks like a pending migration. If a service times out, check the primary's logs and the service role's `USAGE` on `conditions` and `SELECT` on the journal. Keep all services on the same release even when this version check passes.

### Database roles and grants

After migrations, the schema owner calls `conditions.grant_consumer_roles()` with its own privileges. OpenMapX provisions roles for approved services, including optional ones, and sets `search_path` to `conditions, extensions`.

| Role                           | Access                                                                                                                                                                                                                                                               |
| ------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `openconditions_ingest`        | Both ingest processes use this login. The primary initializes the schema, manages partitions and refreshes grants. Use the same login for a stopped migration.                                                                                                       |
| `openconditions_contributions` | Works with reporters, blocks, votes, evidence, issuer keys, tokens and affected records. Publishes them with their version and events. The ingest sweep deletes reporters.                                                                                           |
| `openconditions_federation`    | Reads sources, records and the archive index, stores keys, grants and what peers send, and maintains the journal. It changes your own records, readings and what was derived from them only to erase a record. Only the outbox can be truncated for an epoch change. |
| `openmapx_tiles_owner`         | OpenMapX role without login. Reads traffic tile inputs, licence policy and the functions the tile needs. No access to credentials or crowd reports.                                                                                                                  |

Contributions and federation also read the migration journal and the [instance ID and key checks](identity.md). For individual permissions, see the [grants checked by bootstrap](https://github.com/OpenConditions/openconditions/blob/main/services/ingest/src/ops/consumer-grants.ts).

## Connection budget

OpenMapX limits each extension role to 20 connections. The primary can use 11 and a [second ingest process](ingest.md#a-second-ingest-process) another 6. Allow one more for a migration and up to two per operator command. These are maximums. Run one command at a time under load and allow for extra processes during handover.

| Ingest pool                         | Primary | Second process | Statement / lock / idle transaction timeout |
| ----------------------------------- | ------: | -------------: | ------------------------------------------- |
| `openconditions-ingest-writer`      |       4 |              3 | 5 min / 1 min / 10 min                      |
| `openconditions-ingest-api`         |       3 |              0 | 20 s / 5 s / 1 min                          |
| `openconditions-ingest-maintenance` |       2 |              1 | 1 h / 5 s / 15 min                          |
| `openconditions-ingest-authority`   |       1 |              1 | 10 s / 5 s / 10 s                           |
| `openconditions-ingest-lease`       |       1 |              1 | 10 s / 5 s / 10 s                           |

A poll that hits a database timeout reports `db_timeout:` and retries on its next scheduled run. If hourly partition maintenance finds a table locked, it tries again after 13 to 23 seconds until it gets through. At startup, ingest retries partition creation up to five times before giving up.

The authority connection admits each poll and reserves its requests, so those never wait for a large publication. The lease connection renews the process's role. A process that loses its role stores nothing more, answers `GET /status` with 503 and exits within about ten seconds.

Unused pool connections close after 30 seconds, except these two. Federation has its own role with four connections for requests, pulls and scheduled work, one for its process lock and one per administrator command. Contributions uses a separate login.

If PostgreSQL reports `too many connections for role`, check `pg_stat_activity` by user and application name before increasing limits. Standalone deployments can set `OPENCONDITIONS_DB_WRITER_MAX`, `OPENCONDITIONS_DB_API_MAX` and `OPENCONDITIONS_DB_MAINTENANCE_MAX` to positive integers for ingest, and `OPENCONDITIONS_DB_POOL_MAX` for federation's request pool. OpenMapX does not expose these settings.

## Databases of earlier releases

The schema starts from one baseline, and there is no path to it from a database that 0.12.0 or an earlier release created. Ingest stops at such a database with `unsupported migration history in conditions` and leaves it as it was. `cannot initialize a nonempty conditions schema` means that something else already made tables there. Keep the old database, [prepare an empty one](#preparing-a-standalone-database) and set the instance up there. Use the same [instance ID and secrets key](identity.md) if you keep the instance's name.

Bootstrap also refuses a database whose migration journal is newer than its own build. Use an image at least as new as the database.

## Changing the schema

The [migrations directory](https://github.com/OpenConditions/openconditions/tree/main/packages/core/drizzle) holds a generated baseline and one file of hand-written SQL for what Drizzle cannot express, such as functions, triggers and grants. Edit the [schema code](https://github.com/OpenConditions/openconditions/tree/main/packages/core/src/db) for tables, columns, defaults, constraints, indexes and keys. No release has shipped this baseline yet, so generate it again instead of adding a migration, and change the hand-written file in place. Once a release has shipped it, leave both files unchanged and add a migration with `pnpm --filter @openconditions/core db:generate`, or with `--custom --name <name>` for SQL of your own.

Two other things depend on the schema and need an entry with each change of it.

- **The Core version.** An importer release names the Core versions it was tested with. [`core-versions.json`](https://github.com/OpenConditions/openconditions/blob/main/services/ingest/core-versions.json) records the schema and the import rules of each one. Until a version is released, correct its entry. After that, raise `version` in `services/ingest/package.json` and add an entry. A test fails if the last one does not match the code.
- **The setup export.** An export restores into every later version. If you add a table or column that [`setup/contents.ts`](https://github.com/OpenConditions/openconditions/blob/main/services/ingest/src/setup/contents.ts) saves, give it `since` with the `when` of its migration. Give a column `before` as well, the value it has for an export made earlier. Removing or renaming one needs a step that reads the old form. `setup.integration.test.ts` restores an export that the first release made. Its fixture may be made again with `UPDATE_CONTRACTS=1` only until that release is out.

Use identity columns generated by default for IDs and `CHECK` constraints for closed sets. Name constraints and indexes `<table>_pkey`, `<table>_<columns>_key`, `<table>_<column>_fkey`, `<table>_<columns>_idx` or `<table>_<what>_check`. Use explicit `foreignKey({ name })` and `primaryKey({ name })` declarations. For expression indexes, nontrivial predicates, different collations or names longer than 63 characters, describe the purpose between the table prefix and kind suffix. See [schema convention checks](https://github.com/OpenConditions/openconditions/blob/main/services/ingest/src/__tests__/baseline-schema.integration.test.ts).

### Drift gate

Commit the migration, snapshot and journal together. Run `pnpm check:migrations` on a committed tree. It runs Drizzle's check and generate commands and verifies that the migrations directory stays clean. If it fails, check for missing migrations, schema load errors, pending rename questions and uncommitted changes. A zero exit code from Drizzle alone can miss those failures.
