# Database migrations

OpenConditions keeps its database schema in the Drizzle schema code under `packages/core/src/db/*schema.ts` and its migrations in `packages/core/drizzle`. `runMigrations()` in `packages/core/src/db/migrate.ts` requires PostGIS to already be installed, creates the `conditions` schema only when it is missing, and then applies every migration the database has not seen yet, under an advisory lock and in one transaction.

## Who migrates

By default the primary and the optional heavy-feeds process (`OPENCONDITIONS_INGEST_ROLE=feeds`, the `openconditions-ingest-heavy` service) each run `runMigrations()` after claiming their work. They share the same database role. For [rolling deployments](../services/ingest/README.md#rolling-deployments), a positive `OPENCONDITIONS_INGEST_HANDOVER_MS` skips migrations and grant refreshes on both roles. Startup then requires the latest applied migration timestamp to match the build exactly. To change the schema, stop all ingest processes and start the new version with handover disabled.

`runMigrations()` never runs `CREATE EXTENSION` (it stops with the statement a superuser must run if PostGIS is absent) and creates `conditions` only when it is missing, recording each applied migration in `conditions.__drizzle_migrations` inside that schema. A role that already owns `conditions` therefore needs no `CREATE` privilege on the database, the history never mixes with another Drizzle project's in a shared database, and dropping `conditions` drops its history with it. Code sets no `search_path`: under OpenMapX the platform configures each role's search path (`conditions, extensions`, where PostGIS lives in `extensions`) from the service manifests; in standalone deployments the operator sets it.

The contributions and federation services apply no migrations. At start they call `waitForSchemaVersion()` (`packages/core/src/db/schema-version.ts`), which polls every two seconds until `max(created_at)` in `conditions.__drizzle_migrations` is at least the `when` of the last entry in the journal (`meta/_journal.json`) their build ships. A newer ingest that applied later migrations satisfies it too. A missing schema, table or read grant counts as not migrated yet. After `OPENCONDITIONS_SCHEMA_WAIT_TIMEOUT_MS` (default 300000) the service stops with the version it expected and what it found. Reading the version takes `USAGE` on `conditions` and `SELECT` on the history table, no DDL right. Every service image carries the migrations folder next to its entry, so the journal is the same file the ingest service migrates from. While they wait for a first migration that takes longer than about three minutes, the contributions and federation services report unhealthy, and they recover once it finishes.

## Upgrading observation keys and public fusion

Stop the old writers before starting the upgraded ingest service. [Back up the database](backup-restore-upgrade.md#backing-up) and keep the old service versions available until you have checked the migration. Start the new primary first, then the other ingest processes, contributions and federation. Coordinate with peers that validate observation IDs for features containing `#`. Older readers can reject those new IDs.

For example, the old key for feature `A#B` also identified component `B` of feature `A`. The migration uses the stored feature and component fields to distinguish them. Existing series keep their numeric IDs. The migration cannot separate readings that have already been combined in one history. Check those series against the original provider records before relying on them. A public fused reading stays hidden until a refresh identifies the source of its location and that source is eligible for publication.

The outbox check requires an object snapshot and no tombstone reason for a create or update. A delete requires a SQL null snapshot and a tombstone reason. If validation fails, the migration transaction rolls back. Check the affected journal entries against the original records and resolve the discrepancy before retrying. Do not truncate the outbox or reset the migration journal.

## Database roles and grants

OpenMapX provisions the database roles requested by all approved services at installation, including optional services. It sets their search path to `conditions, extensions` and mounts each connection through `DATABASE_URL_FILE`. After each migration run, ingest calls `conditions.grant_consumer_roles()` as the schema owner. The function grants access only to roles that exist and runs with the caller's rights. Only the owner can call it.

- `openmapx_tiles_owner` is OpenMapX's role for its traffic tile. OpenMapX's PostGIS service creates it at every start; it cannot log in and owns the function in OpenMapX's `tiles` schema that the tile server calls, which calls `conditions.segment_flow`. It gets `USAGE` on `conditions`, `SELECT` on `road_segment`, `segment_speed`, `source` and `public_license_policy`, and `EXECUTE` on `segment_flow`, `flow_public_licenses` and `flow_osm_credit`: what the tile reads, so credentials, crowd data and every other table stay unreadable to it.
- `openconditions_contributions` is the contributions service's login. It gets `USAGE` on `conditions`, `SELECT` on `conditions.__drizzle_migrations` for the schema version, on `conditions.secrets_key_check` to verify its secrets key and on `conditions.instance_identity` to verify its instance id, and the table privileges its queries use (the identity columns it inserts into need no grant on their sequences): reporters, block list, reports, votes and evidence, the issuer's keys and tokens, the situations and latest readings reports land on, the fused readings they refresh and the feed readings they are checked against. The federation capture triggers run with its rights when it writes a situation or a latest reading, so it also reads the subscriptions and journals into the outbox. It deletes no reporter: the ingest service's sweep does, as the owner, and the reporter strip trigger runs with the deleting role's rights.
- `openconditions_federation` reads the schema version, sealed identity, secrets check, source metadata and archive index. It maintains peer keys, subscriptions, cursors and the journal. Admission writes peer records, revisions, observations and related evidence. Only the outbox can be truncated when a journal epoch changes. The schema version becomes readable in the same transaction as the other grants, so federation waits for them before serving peers.

Only the primary and heavy ingest processes use `openconditions_ingest`. Both run migrations and can grant access as the owner of `conditions`. Ingest maintains the observation partitions under OpenMapX.

`services/ingest/src/__tests__/grants.integration.test.ts` checks that each role holds exactly its grants and renders the traffic tile as a role holding only the tile grants. `services/contributions-api/src/__tests__/role-grants.integration.test.ts` runs the contributions service's flows as a role holding only its grants, so a query that needs a privilege the function does not grant fails there.

In standalone deployments, prepare the database before the ingest service first starts, so contributions and federation find their grants as soon as the first migration is done. The next section has a command for it. A role you create by hand later, or drop and create again, gets its grants once the ingest service restarts (or its migrate runs again).

## Preparing a standalone database

Run the bootstrap command once against an existing PostgreSQL database before starting ingest. OpenMapX provisions its own database, so skip this step there. Use PostgreSQL 16 or later and PostGIS 3 or later. The command creates PostGIS in `public` if needed and otherwise uses its existing schema.

Bootstrap creates the login roles you specify and an empty `conditions` schema owned by `openconditions_ingest`. That role needs no database-wide `CREATE` privilege. Use a dedicated cluster or check its existing roles before you start. PostgreSQL roles and their passwords are shared across databases. Bootstrap refuses service logins with administrative attributes or membership, even indirectly, in an administrative role, a predefined `pg_*` role or another service role. The check excludes `pg_database_owner`, which PostgreSQL assigns implicitly to the database owner. Bootstrap leaves existing database ownership alone. Ingest grants access to the named consumer roles it finds at migration time, including any you left out of the bootstrap settings.

Write each connection URL to its own file readable by the image user (uid 1001). Give each service only its own connection file. All URLs must name the same host, port and database, with an explicit username and password. Percent-encode special characters. Use printable ASCII for service passwords. Only `sslmode` and `application_name` are supported as query parameters. Use a direct connection that preserves the PostgreSQL session for the migration lock.

| Setting (or `<NAME>_FILE`)                  | Connection                                                                     |
| ------------------------------------------- | ------------------------------------------------------------------------------ |
| `OPENCONDITIONS_ADMIN_DATABASE_URL`         | An administrator's, to the database to prepare. No service ever needs it.      |
| `DATABASE_URL`                              | The ingest service's, as `openconditions_ingest`. Required.                    |
| `OPENCONDITIONS_CONTRIBUTIONS_DATABASE_URL` | The contributions service's, as `openconditions_contributions`, if you run it. |
| `OPENCONDITIONS_FEDERATION_DATABASE_URL`    | The federation service's, as `openconditions_federation`, if you run it.       |

```bash
docker run --rm --network <database network> -v "$PWD/secrets:/run/secrets:ro" \
  -e OPENCONDITIONS_ADMIN_DATABASE_URL_FILE=/run/secrets/admin-database-url \
  -e DATABASE_URL_FILE=/run/secrets/ingest-database-url \
  ghcr.io/openconditions/ingest:<version> node dist/bootstrap.js
```

In a checkout, run `pnpm --filter @openconditions/ingest bootstrap`. Bootstrap checks existing logins before making administrative changes in one transaction. If an existing service password differs, correct its URL. Only use `--reset-password <role>` when you intend to change the password everywhere that role is used. PostgreSQL receives a SCRAM verifier for new passwords. Protect the server logs as they can contain these verifiers.

A successful exit means you can start ingest. Bootstrap checks logins again after committing, so a connection failure at this stage can leave the prepared roles and schema in place. Correct the reported problem and rerun the command. Do not remove the schema. An existing service role must already be able to connect for password verification.

Start or restart ingest to apply pending migrations and refresh service grants, including when you add a consumer to a running instance. Then run the same command with `--check` and the service URL files. You can omit the administrator URL for this check. It changes no data and returns success only when the expected migration and the requested roles' grants are present. Start contributions and federation after it succeeds.

On a managed server, ask the provider to install PostGIS if the administrator cannot. The administrator needs `CREATEROLE`, permission to create the schema, and rights to manage any existing roles and grant access to the PostGIS schema. The command sets each new role's search path to `conditions` followed by the PostGIS schema. If an existing role has its own setting, use that explicit pair. A conflicting path or a schema owned by another role stops preparation.

For a logical restore, prepare a fresh database with the original PostGIS schema and all referenced roles. Before starting any service, restore the dump as `openconditions_ingest` with `pg_restore --dbname="$PGDATABASE" --schema=conditions --exit-on-error --single-transaction openconditions.dump`. Keep the instance isolated until you have repeated any erasures made after the backup.

## Connection budget

OpenMapX creates every extension role with `CONNECTION LIMIT 20`, and the ingest primary and the heavy-feeds process connect as `openconditions_ingest`. PostgreSQL refuses a connection past the limit (`too many connections for role`), so every pool these processes open has a fixed maximum, and the maxima add up to at most 20:

| Process                                                           | Pools (maximum connections)                           |  Total |
| ----------------------------------------------------------------- | ----------------------------------------------------- | -----: |
| `openconditions-ingest` (primary)                                 | pipeline 4, HTTP API 3, maintenance 2, claims 1       |     10 |
| `openconditions-ingest-heavy` (feeds)                             | pipeline 3, maintenance 1, claims 1; no HTTP API pool |      5 |
| `runMigrations()` at an ingest process's start                    | 1                                                     |      1 |
| One ops command (`feed-auth`, `raw`, `road-conditions-readiness`) | 1                                                     |      1 |
| **Ingest total**                                                  |                                                       | **17** |

Federation has a separate limit of 20 connections for `openconditions_federation`.

| Process                          | Pools (maximum connections)                   | Total |
| -------------------------------- | --------------------------------------------- | ----: |
| `openconditions-federation`      | requests and scheduled work 2, process lock 1 |     3 |
| One federation admin CLI command | 1                                             |     1 |
| **Federation total**             |                                               | **4** |

A connection only opens when a pool needs it, so the sum is a ceiling, not the usual load. Run one ops command at a time against an instance under load. `scripts/__tests__/service-manifests.test.ts` sums these maxima from the code and fails when they pass 20 or when a new `postgres()` call appears in these services. Contributions has its own role.

A standalone deployment without these role limits may raise the pools: `OPENCONDITIONS_DB_WRITER_MAX`, `OPENCONDITIONS_DB_API_MAX` and `OPENCONDITIONS_DB_MAINTENANCE_MAX` for the ingest processes (see [the ingest README](../services/ingest/README.md)) and `OPENCONDITIONS_DB_POOL_MAX` for the federation service's request and cron pool. None of them is a setting under OpenMapX.

## The baseline

OpenConditions 0.9.0 shipped two baseline migrations. `0000_baseline.sql` is generated by drizzle-kit from the schema code and is never edited by hand. `0001_database_objects.sql` is a `--custom` migration with what drizzle-kit cannot express: the partitioned `observation` table and its index, the storage settings of `observation_latest`, the functions (among them `conditions.segment_flow`, the traffic tile OpenMapX serves), the federation capture triggers, the trigger that strips a deleted reporter's key from what it reported, the federation journal's first epoch and the original grant function for tiles and contributions. A test (`packages/core/src/__tests__/migration-files.test.ts`) refuses any other kind of statement in the custom file. Everything drizzle-kit can express, such as tables, columns, defaults, CHECKs, indexes and keys, belongs in the schema code.

The baseline replaced a history of 107 migrations (`0000` to `0106`). That history is preserved in Git up to commit `09e880bd`. A database created by it is not upgraded: migrating it fails with "relation already exists", and it has to be dropped and created again.

## Changing the schema

Keep shipped migrations unchanged. For example, `0002_federation_grants.sql` replaces `conditions.grant_consumer_roles()` so that both fresh installations and existing 0.9.0 databases receive the federation grants on ingest startup. Keep the existing schema when upgrading from 0.9.0.

For a schema change, edit the schema code and run `pnpm --filter @openconditions/core db:generate`. For objects drizzle-kit cannot express, run `pnpm --filter @openconditions/core db:generate --custom --name <name>` and write the SQL in the new migration. Commit the migration, snapshot and journal together, then run `pnpm check:migrations`.

Every constraint and index is named after its table and columns: `<table>_pkey`, `<table>_<columns>_key`, `<table>_<column>_fkey`, `<table>_<columns>_idx` and `<table>_<what>_check`. drizzle-orm's `.references()` and an unnamed composite `primaryKey()` cannot carry such a name, so foreign keys are declared with `foreignKey({ name })` and composite primary keys with `primaryKey({ name })`. A partial index that selects rows by more than whether a column is null, an index in another collation than its column's, an index on an expression and a name past PostgreSQL's 63 characters are named for their purpose instead, still with the table as prefix and the kind as suffix. Ids are identity columns generated by default, never `serial`, and a closed set of values gets a CHECK. The schema conventions test in `services/ingest/src/__tests__/baseline-schema.integration.test.ts` checks all of this against the catalog.

## Drift gate

`pnpm check:migrations` (`scripts/check-drizzle-drift.ts`) runs `drizzle-kit check` and `drizzle-kit generate` in `packages/core`, each with a timeout. It passes only when `check` reports "Everything's fine", `generate` reports "No schema changes, nothing to migrate", neither prints an error, and `git status` shows no change in the migrations folder. Checking the messages matters: without a terminal, drizzle-kit refuses a rename question, and fails to load broken schema code, while still exiting 0 and writing nothing. The gate therefore fails when the schema code has a change no migration carries, when drizzle-kit would have to ask, and when the folder has uncommitted changes, so run it on a committed tree. CI runs it in the typecheck and test job.
