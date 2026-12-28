# Backing up, restoring and upgrading a standalone instance

This guide is for an operator who runs the OpenConditions services on their own PostgreSQL server, without OpenMapX. It uses the PostgreSQL client tools and no particular backup product or hosting platform. The commands read the connection from the usual variables (`PGHOST`, `PGPORT`, `PGDATABASE`, `PGUSER`, and `PGPASSFILE` for the password). Use client tools of the server's major version or later, and at least version 16.

## What to preserve

Back up the `conditions` schema, the services' volumes and the configuration you keep yourself. Keep a separate, protected log of erasures, reporter deletions and blocks so you can replay decisions made after the backup.

| Data                                                         | Where                                                  | If it is lost                                                                                                                                         |
| ------------------------------------------------------------ | ------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| Secrets key                                                  | Your configuration                                     | The encrypted secrets cannot be read again. You need [new logins, issuer keys and a new federation identity](../README.md#secrets-encrypted-at-rest). |
| [Instance id](../README.md#the-instance-id)                  | Your configuration, and sealed in the database         | Read it from `conditions.instance_identity`. Every service must be given that value.                                                                  |
| Other settings, tokens, feed credentials, actor and peers    | Your configuration                                     | Set them again. Peers must be pinned again from a trusted copy of their keys.                                                                         |
| Crowd reports, votes, reporters and block lists              | Database                                               | Cannot be rebuilt.                                                                                                                                    |
| Federation keys, subscriptions, journal and erasures         | Database                                               | Peers have to pin a new identity, and nothing remembers what was erased.                                                                              |
| Record revisions, observation history and rollups            | Database                                               | Past readings cannot be polled again.                                                                                                                 |
| Current feed records                                         | Database                                               | The next successful polls bring them back, for feeds that still publish them.                                                                         |
| Registry cache                                               | Federation volume, `/data/registry`                    | [Establish trust in the registry again](federation-onboarding.md#restoring-or-moving-the-database). Not used without a registry.                      |
| Nightly archive                                              | Ingest volume, `OPENCONDITIONS_ARCHIVE_DIR`            | Earlier nights cannot be rebuilt. The next build writes tonight's files.                                                                              |
| Raw payloads                                                 | Each ingest process's volume, `OPENCONDITIONS_RAW_DIR` | Past payloads can no longer be replayed. Serving and polling do not need them.                                                                        |
| Last good remote catalogue (`feeds/remote-snapshot.json`)    | Ingest volume, `OPENCONDITIONS_STATE_DIR`              | Fetched again at the next start, if the remote bundle is reachable.                                                                                   |
| Cruscotto Italia request budget (`cruscotto-italia-client/`) | Ingest volume, `OPENCONDITIONS_STATE_DIR`              | The provider's cooldown is forgotten. See [the PUN notes](pun-qualification.md).                                                                      |

Keep the configuration, and above all the secrets key, apart from the database backup. A dump holds the encrypted secrets, so whoever has both can read them. A dump also holds pseudonymous reporter keys and restricted records, so protect it as you protect the database.

The OpenLR resolver's road graph is in its own `openlr` schema, which the dump below leaves out. [Build it again](../services/openlr-resolver/README.md) after a restore.

## Backing up

### What a backup guarantees

- **The dump is one consistent state of the `conditions` schema**, even while the services write. Everything committed after its snapshot is missing, so you can lose as much as the time between two backups.
- **It covers nothing else.** Roles and passwords, PostGIS, the volumes and your configuration, with the secrets key, need their own copies.
- **It is not consistent with the volumes.** The steps after a restore reconcile the two.
- **Matching row counts show that no table is missing or cut short.** They do not compare the content of the rows. Only a [rehearsed restore](#rehearsing-a-restore) shows that you can recover the instance.

### The database

Dump the `conditions` schema as `openconditions_ingest`, the role that owns it. The services can keep running, as the dump reads one snapshot. Save these two files side by side. Run the command in a new private directory for each backup. The first script writes the dump and counts the rows in the same snapshot, so the counts describe exactly what the dump holds.

`backup.sql`:

```sql
\set ON_ERROR_STOP on
BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
SELECT pg_export_snapshot() AS snapshot \gset
\setenv SNAPSHOT :snapshot
\! pg_dump --format=custom --schema=conditions --snapshot="$SNAPSHOT" --file=openconditions.dump
\if :SHELL_ERROR
  DO $$ BEGIN RAISE EXCEPTION 'pg_dump failed'; END $$;
\endif
\ir counts.sql
COMMIT;
```

`counts.sql`:

```sql
SELECT format('SELECT %L, count(*) FROM conditions.%I', relname, relname)
  FROM pg_class
 WHERE relnamespace = 'conditions'::regnamespace
   AND relkind IN ('r', 'p') AND NOT relispartition
 ORDER BY relname COLLATE "C"
\gexec
```

```bash
psql -XqAt -o openconditions.counts -f backup.sql
```

Keep `openconditions.dump` and `openconditions.counts` together, along with the version of the images that were running. Note the schema PostGIS is installed in, because the restore needs the same one:

```sql
SELECT extnamespace::regnamespace FROM pg_extension WHERE extname = 'postgis';
```

Check that the command exited with 0 and that the counts of `source`, `situation`, `feature` and `observation` look right for your instance. A dump of the wrong database or schema can restore without any error.

A physical backup (`pg_basebackup`, a provider's snapshots or point-in-time recovery) can reduce data loss if you also retain the WAL needed for point-in-time recovery. It restores the whole server with its roles, and it cannot be restored to another major version. Keep a logical dump as well before each upgrade.

### The volumes

The database and the volumes do not have to come from the same moment. Reconcile them [before startup](#3-reconcile-the-restored-data-while-stopped). Copy a volume while its service is stopped, or from a filesystem snapshot.

- Copy the federation volume whenever you use a registry. An older copy lacks part of the history that protects against a rollback, so keep the latest one.
- Copy the archive if you want to keep its earlier nights.
- Copy each state directory and any separate PUN coordination directory. Keep a record of which sources each ingest process polled and where it stored their files.
- The raw payloads are optional. They can take 10 GiB for each ingest process and are only a replay cache.

## Restoring

Take the public API, peer endpoints and archive distribution offline, including direct routes, mirrors and cached copies you control. Stop all OpenConditions services, automatic restarts and other writers. Primary ingest serves records itself as soon as it starts. Keep the recovery network private and block outgoing peer traffic until you have replayed decisions, checked the archives and verified the restored data. Leave the old instance stopped when you switch over.

For a physical restore, recover the whole cluster in isolation using your backup procedure. Check the recovery point, roles and database, then go to [the checks before startup](#3-reconcile-the-restored-data-while-stopped). The following two steps are for a logical dump.

### 1. Prepare an empty database

Create a fresh database and keep the original intact. Check the host, database and user with `\conninfo` in `psql`. Inventory anything outside `conditions` that needs the data, such as reporting views, and arrange to recreate or reconnect it on the new target. The schema dump omits these objects.

**Dropping the schema with `CASCADE` can delete dependent objects in other schemas**, including views owned by other users. Do not reset a shared database in place. If you have to plan an in-place replacement, first inventory all dependencies, agree on downtime and reconstruction with their owners, and verify a restorable backup of the entire affected database. A dump of `conditions` alone cannot undo that deletion.

If your release includes `node dist/bootstrap.js`, you can use the [database preparation command](database-migrations.md) instead of the SQL below. On the fresh target, install PostGIS first if the source used a schema other than `public`. Supply URLs for every service role in the dump and arrange any additional grantees separately. Stop after bootstrap prepares the empty schema. **Do not start ingest before restoring the dump.** It would create the tables the restore needs to create.

As administrator, install PostGIS in the same schema as on the source (here `extensions`). Use `psql -X -v ON_ERROR_STOP=1` on the new target. Roles belong to the whole cluster. Every grantee in the dump must exist, including `openmapx_tiles_owner` if present. Skip `CREATE ROLE` for existing, verified service accounts. Omit a role and its settings only if neither your deployment nor the dump needs it. Stop if an account belongs to someone else. The [role settings](database-migrations.md#database-roles-and-grants) below apply only to this database.

```sql
CREATE SCHEMA extensions;
CREATE EXTENSION postgis SCHEMA extensions;
CREATE ROLE openconditions_ingest LOGIN;
CREATE ROLE openconditions_contributions LOGIN;
CREATE ROLE openconditions_federation LOGIN;
ALTER ROLE openconditions_ingest IN DATABASE :"DBNAME" SET search_path = conditions, extensions;
ALTER ROLE openconditions_contributions IN DATABASE :"DBNAME" SET search_path = conditions, extensions;
ALTER ROLE openconditions_federation IN DATABASE :"DBNAME" SET search_path = conditions, extensions;
GRANT USAGE ON SCHEMA extensions
  TO openconditions_ingest, openconditions_contributions, openconditions_federation;
CREATE SCHEMA conditions AUTHORIZATION openconditions_ingest;
```

Set passwords for new logins with `\password <role>` in `psql`. Leave existing passwords alone. If PostGIS lives in `public`, use that schema throughout and skip creating it. Make sure only trusted roles can create objects on the search path.

### 2. Restore the dump and compare counts

Switch to `openconditions_ingest` on the **new** database. Confirm the connection and that `conditions` is empty. Restore only a trusted dump, without administrator privileges.

```bash
pg_restore --dbname="$PGDATABASE" --schema=conditions --exit-on-error --single-transaction openconditions.dump
```

A failed restore rolls back the transaction. If a table already exists, check the target before retrying. An error such as `schema "extensions" does not exist` can mean that PostGIS is in a different schema.

Before changing any data, compare the row counts. Both commands must succeed and `diff` must print nothing.

```bash
psql -XqAt -v ON_ERROR_STOP=1 -o restored.counts -f counts.sql
diff openconditions.counts restored.counts
```

### 3. Reconcile the restored data while stopped

Use the release that wrote the backup. Point each service and one-off command at the restored database. Supply the original instance id and secrets key to the services that need them. Verify the sealed id against your configuration. Never delete rows from `instance_identity` or `secrets_key_check` to get past a mismatch.

**Decisions.** Replay decisions since the backup from your separate log before any service starts. For a logical restore, first refresh the service grants as `openconditions_ingest` so the offline commands can use the restored schema.

```sql
SELECT conditions.grant_consumer_roles();
```

Run the federation image's [operator commands](federation-onboarding.md#operator-commands) as one-off processes with the original instance id and the database login used by that release of federation (`openconditions_federation` [since 0.10.0](release-notes/0.10.0.md)). Repeat each [erasure](federation-gdpr.md) with `node dist/admin.js erase <situation|feature|offer> <recordId>` and peer block with `node dist/admin.js block <instanceId>`. Check the results, including `node dist/admin.js blocked`. Resolve missing records against the log and any retained copies. Repeat manual reporter deletions and restore reporter blocks too. Keep affected data offline if you cannot account for a decision.

**Nightly archive.** Restore the files to a private directory. The database may say an erasure was applied even though an older file still contains the record. As `openconditions_ingest`, clear the list of completed archive rewrites on the restored database so the next build checks again.

```sql
DELETE FROM conditions.archive_erasure;
```

The [nightly build](archive.md#nightly-build) checks only erasures still in force and dated files up to each erasure's day. Check older decisions and any other copies against your log. Remove erased content manually or leave out those files. If the job is disabled, keep the archive offline until you have reconciled it by hand or built it again.

**State directory.** Restore the last good remote catalogue and check it against current restrictions. If a lease was copied, inspect `cruscotto-italia-client/lease/owner.json` in the state directory (or `lease/owner.json` under `PUN_COORDINATION_DIR` if set). Confirm that every process sharing the directory has stopped and no acquisition owns the lease. Check for a failed budget write and respect the latest provider cooldown. Repair any storage failure first. Only then remove the stale `lease` directory. Keep `budget.json`. If ownership or the cooldown is uncertain, leave those feeds stopped.

**Raw payloads.** Restore and verify every primary and heavy-feed mount before deciding that any files are lost. Compare these keys with the files under **all** the raw directories, including volumes that held a source before it moved.

```sql
SELECT source_id, storage_key FROM conditions.raw_payload
 WHERE evicted_at IS NULL ORDER BY source_id, storage_key;
```

Skip cleanup if nothing is missing or a volume is unaccounted for. The index is shared, but `forget-missing` sees only one directory. A stopped process holds no feed claims to protect its files. Never run this cleanup without explicit source ids. If a source spans volumes, first gather all of its surviving files under their storage keys in the directory you will check, or skip that source.

For example, suppose only `nl-ndw-events` lost files and all its surviving files are in the primary volume. Run this preview in a one-off ingest container with the primary role and `OPENCONDITIONS_RAW_DIR` pointing to that volume.

```bash
node dist/raw.js forget-missing nl-ndw-events
```

Replace the example id in both commands. If the source and count match the losses you confirmed across all volumes, mark those entries evicted in the same container environment. Otherwise stop and check the mounts again.

```bash
node dist/raw.js forget-missing nl-ndw-events --apply
```

**Federation.** Restore the latest trusted registry cache or [re-establish trust](federation-onboarding.md#restoring-or-moving-the-database). After a physical rollback, run `DELETE FROM conditions.federation_journal;` on the restored database before starting federation to request a new epoch. A logical restore to a fresh database normally triggers `database-replaced` automatically. If you cannot rely on detection, request the new epoch explicitly. Keep the outbox, including its deletes.

### 4. Verify privately before reopening

1. Start primary ingest with rolling handover disabled (`OPENCONDITIONS_INGEST_HANDOVER_MS=0`). Wait for `GET /status` to report healthy. Ingest runs migrations and refreshes the other roles' grants. Check feed logins with `node dist/feed-auth.js status` in the ingest container. A provider may have replaced a refresh token since the backup. Log in again where needed.
2. Start the heavy-feeds process and contributions if used, still privately. Check a known record and a successful poll as in [the rehearsal](#rehearsing-a-restore). Check that erased content and reporter data have not returned. A read by id may still serve a tombstone without the erased content.
3. Wait for the next private archive build if you restored files. Check its logs for failed writes and failed erasure rewrites. Verify retained nights and the latest files against your decisions before distributing them or enabling peer backfill. A healthy ingest process alone does not establish that the build succeeded. Withhold unverified copies.
4. Once these checks pass, start federation if used. Verify the new journal epoch in the logs before allowing peer traffic. Restore the public routes and archive distribution only for verified data. Check peer reconciliation as described in the [federation guide](federation-onboarding.md#restoring-or-moving-the-database).

## Upgrading

Read the [release notes](release-notes) of every version between yours and the new one. Databases from before 0.9.0 [cannot be upgraded](database-migrations.md#the-baseline).

1. Stop every OpenConditions service, the primary ingest service last.
2. Back up the database as above, and note the version you are leaving.
3. Start the primary ingest service on the new version with rolling handover disabled, and wait until it is healthy. It applies all pending migrations in one transaction. If one fails, the schema stays as it was.
4. Start the other services on the same version.
5. Check that poll times advance on `GET /feeds/status`.

This order works for every supported upgrade. The [rolling handover](../services/ingest/README.md#rolling-deployments) avoids the interruption, but only between versions with the same schema, catalogue, feed assignments and stored formats, since it applies no migration. To see whether a version adds migrations, compare the entries it ships with the number the database has applied:

```bash
docker run --rm --entrypoint cat <ingest image> dist/drizzle/meta/_journal.json
psql -XAt -c 'SELECT count(*) FROM conditions.__drizzle_migrations'
```

### Going back

Migrations only go forward. Check the migration journal before going back. A startup error can happen after the transaction commits, for example when ingest refreshes grants.

| Situation                                                | How to go back                                                                                                    | What you lose                        |
| -------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- | ------------------------------------ |
| The migration transaction rolled back                    | Start the old image again. The transaction left the schema and the migration history as they were.                | Nothing                              |
| The new version added no migration                       | Check its release notes for changes to stored data. If there are none, stop the services and start the old image. | Nothing                              |
| The new version applied a migration, or you are not sure | Stop every service, [restore](#restoring) the pre-upgrade backup to a fresh database and use the old image.       | Everything written since that backup |

The last row applies unless the release notes say that the old version can use the new schema. What you lose there includes crowd reports, readings and erasures, so go through the [checks before startup](#3-reconcile-the-restored-data-while-stopped) as well. Peers keep what they received in the meantime until [their comparison with this instance](federation-onboarding.md#restoring-or-moving-the-database) has run. If you may need the newer data, back up the upgraded database before you replace it. Only the new version can use that second backup.

**A healthy old image does not prove a downgrade is safe.** Bootstrap refuses a migration journal newer than the one in its image. Starting ingest directly can skip that check. The old code may start successfully and still read or write the new format incorrectly.

## Rehearsing a restore

Practise on a separate database server with private copies of the volumes. Apply the shutdown and isolation steps to the rehearsal environment only. The copy has the real identity and secrets of your instance.

- **Leave federation off.** An enabled service would sign as your instance and contact its peers.
- Use a [mounted feed](../services/ingest/README.md#feed-sources--layered-delivery) with a distinct id and a credential-free test endpoint you control. Set `OPENCONDITIONS_INGEST_FEEDS` to that id, clear `OPENCONDITIONS_INGEST_FEEDS_EXCLUDE` and set `OPENCONDITIONS_FEEDS_REMOTE_ENABLED=false`. Leave other ingest processes off. Allow outbound traffic only to the fixture and test database so the copy cannot spend a live refresh token or use a provider's request quota.
- **Do not expose it publicly.**

Follow the restore through private verification. Skip live provider logins and the step that enables federation. Keep traffic off throughout.

1. Check that the restore exits with 0 and the row counts match.
2. On this copy only, try starting ingest with a different instance id and then with a different secrets key. Expect `InstanceIdMismatchError` and a wrong-key error respectively. Neither attempt should open the HTTP listener.
3. Start ingest with the original id and key and check `GET /status`. Repeat the health check for contributions after starting it.
4. Read a known record with `GET /situations/<id>` or `GET /features/<id>`. Compare its content with the source. Check an erased id too if available.
5. Confirm that the fixture feed's next poll succeeds. Check that `last_network_success_at` in `conditions.source_status` for that source is newer than the start of the rehearsal.

Note the date, the versions and how long it took, then delete the copy and its secrets.

`services/ingest/src/__tests__/backup-restore.integration.test.ts` runs the guide's backup and restore on a populated database. It checks offline erasures, an older archive and two raw volumes. Run the separate service checks above to verify HTTP and polling.
