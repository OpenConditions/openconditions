# Database migrations

OpenConditions keeps its database schema in the Drizzle schema code under `packages/core/src/db/*schema.ts` and its migrations in `packages/core/drizzle`. `runMigrations()` in `packages/core/src/db/migrate.ts` requires PostGIS to already be installed, creates the `conditions` schema only when it is missing, and then applies every migration the database has not seen yet, under an advisory lock and in one transaction.

## Who migrates

By default the primary and the optional heavy-feeds process (`OPENCONDITIONS_INGEST_ROLE=feeds`, the `openconditions-ingest-heavy` service) each run `runMigrations()` after claiming their work. They share the same database role. For [rolling deployments](../services/ingest/README.md#rolling-deployments), a positive `OPENCONDITIONS_INGEST_HANDOVER_MS` skips migrations and grant refreshes on both roles. Startup then requires the latest applied migration timestamp to match the build exactly. To change the schema, stop all ingest processes and start the new version with handover disabled.

`runMigrations()` never runs `CREATE EXTENSION` (it stops with the statement a superuser must run if PostGIS is absent) and creates `conditions` only when it is missing, recording each applied migration in `conditions.__drizzle_migrations` inside that schema. A role that already owns `conditions` therefore needs no `CREATE` privilege on the database, the history never mixes with another Drizzle project's in a shared database, and dropping `conditions` drops its history with it. Code sets no `search_path`: under OpenMapX the platform configures each role's search path (`conditions, extensions`, where PostGIS lives in `extensions`) from the service manifests; in standalone deployments the operator sets it.

The contributions and federation services apply no migrations. At start they call `waitForSchemaVersion()` (`packages/core/src/db/schema-version.ts`), which polls every two seconds until `max(created_at)` in `conditions.__drizzle_migrations` is at least the `when` of the last entry in the journal (`meta/_journal.json`) their build ships. A newer ingest that applied later migrations satisfies it too. A missing schema, table or read grant counts as not migrated yet. After `OPENCONDITIONS_SCHEMA_WAIT_TIMEOUT_MS` (default 300000) the service stops with the version it expected and what it found. Reading the version takes `USAGE` on `conditions` and `SELECT` on the history table, no DDL right. Every service image carries the migrations folder next to its entry, so the journal is the same file the ingest service migrates from. While they wait for a first migration that takes longer than about three minutes, the contributions and federation services report unhealthy, and they recover once it finishes.

## Upgrading observation keys and public fusion

Stop the old writers before starting the upgraded ingest service. Back up the database and keep the old service versions available until you have checked the migration. Start the new primary first, then the other ingest processes, contributions and federation. Coordinate with peers that validate observation IDs for features containing `#`. Older readers can reject those new IDs.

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

The ingest image has a command that prepares an existing database, on your own server or a provider's. It needs PostgreSQL 16 or later and does only what an administrator must do before the first migration:

- creates the PostGIS extension in `public` when the database does not have it yet, or uses it where it is;
- creates a login role for each service you give it a connection for, with no other attribute;
- lets the role connect and use the schema PostGIS is in, where `PUBLIC` may not, and sets its search path in this database;
- creates the empty schema `conditions`, owned by `openconditions_ingest`, so that role needs no `CREATE` on the database.

Tables, functions and grants stay with the migrations. OpenMapX does all of this itself, so do not run the command there.

Write each connection to a file of its own, readable by the image's user (uid 1001). Each service later reads the same file through its own `DATABASE_URL_FILE`. Percent-encode special characters in the passwords, which must be printable ASCII.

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

In a checkout, the command is `pnpm --filter @openconditions/ingest bootstrap`. It makes its changes in one transaction, then logs in as each service and checks that it finds PostGIS. It exits with 0 only when the database is ready.

You can run it again at any time, for example to add the federation role to a running instance, which also gives that role its grants. What is already right stays as it is. When it finds something it did not expect, such as a `conditions` schema with another owner, a service role that is a superuser or a different search path, it says what to correct and changes nothing. It never drops anything, and it keeps the password of an existing role: when the URL holds another one, it says so, and `--reset-password <role>` replaces it.

`--check` reports what is missing and changes nothing. It needs no administrator connection when the ingest role exists, which helps with a provider that creates extensions and roles through its own console.

The administrator needs to be a superuser only where the server requires one to create PostGIS. Otherwise `CREATEROLE` and ownership of the database are enough. When PostgreSQL refuses a step, the command names the right it needs.

The command never prints a password. It sends PostgreSQL only the SCRAM-SHA-256 verifier of a new password, so the password does not reach the server's log either.

To restore a dump of the `conditions` schema into a new database, prepare that database first. Then restore as a superuser with `pg_restore --exit-on-error --clean --if-exists`, which replaces the empty schema and keeps the owners and grants of the dump.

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
