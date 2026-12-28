# Backing up, restoring and upgrading a standalone instance

This guide is for an operator who runs the OpenConditions services on their own PostgreSQL server, without OpenMapX. It uses the PostgreSQL client tools and no particular backup product or hosting platform. The commands read the connection from the usual variables (`PGHOST`, `PGPORT`, `PGDATABASE`, `PGUSER`, and `PGPASSFILE` for the password). Use client tools of the server's major version or later, and at least version 16.

## What to preserve

Everything is in three places: the `conditions` schema of the database, the services' volumes, and the configuration you keep yourself.

| Data                                                         | Where                                                  | If it is lost                                                                                                                                         |
| ------------------------------------------------------------ | ------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| Secrets key                                                  | Your configuration                                     | The encrypted secrets cannot be read again. You need [new logins, issuer keys and a new federation identity](../README.md#secrets-encrypted-at-rest). |
| Instance id                                                  | Your configuration, and sealed in the database         | Read it from `conditions.instance_identity`. Every service must be given that value.                                                                  |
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

Dump the `conditions` schema as `openconditions_ingest`, the role that owns it. The services can keep running, as the dump reads one snapshot. Save these two files side by side. The first writes the dump and counts the rows in the same snapshot, so the counts describe exactly what the dump holds.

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

A physical backup (`pg_basebackup`, a provider's snapshots or point-in-time recovery) works too and loses less between backups. It restores the whole server with its roles, and it cannot be restored to another major version. Keep a logical dump as well before each upgrade.

### The volumes

The database and the volumes do not have to come from the same moment. [After the restore](#after-the-restore) says how to reconcile them. Copy a volume while its service is stopped, or from a filesystem snapshot.

- Copy the federation volume whenever you use a registry. Always keep the latest copy: an older one has forgotten part of the history that protects against a rollback.
- Copy the archive if you want to keep its earlier nights.
- The raw payloads are optional. They can take 10 GiB for each ingest process and are only a replay cache.

## Restoring

### 1. Prepare an empty database

Stop every OpenConditions service. As an administrator, install PostGIS **in the schema it had in the source**, here `extensions`, and create the roles of the services you use. The [roles and grants](database-migrations.md#database-roles-and-grants) are described with the migrations.

```sql
CREATE SCHEMA extensions;
CREATE EXTENSION postgis SCHEMA extensions;
CREATE ROLE openconditions_ingest LOGIN;
CREATE ROLE openconditions_contributions LOGIN;
CREATE ROLE openconditions_federation LOGIN;
ALTER ROLE openconditions_ingest SET search_path = conditions, extensions;
ALTER ROLE openconditions_contributions SET search_path = conditions, extensions;
ALTER ROLE openconditions_federation SET search_path = conditions, extensions;
GRANT USAGE ON SCHEMA extensions
  TO openconditions_ingest, openconditions_contributions, openconditions_federation;
CREATE SCHEMA conditions AUTHORIZATION openconditions_ingest;
```

Set the passwords with `\password <role>` in `psql`, which sends them hashed. Create every role that the source had, `openmapx_tiles_owner` included if it exists there, because the dump grants rights to them.

To restore in place instead, into the database that already has the roles, first make sure you no longer need what is there. Then replace only the schema. This deletes all OpenConditions data in that database:

```sql
DROP SCHEMA conditions CASCADE;
CREATE SCHEMA conditions AUTHORIZATION openconditions_ingest;
```

### 2. Restore the dump

Run this as `openconditions_ingest`, before any service starts:

```bash
pg_restore --dbname="$PGDATABASE" --schema=conditions --exit-on-error --single-transaction openconditions.dump
```

It needs no administrator rights. A failed restore leaves the schema empty, and a restore into a schema that already holds OpenConditions tables stops without changing them. `schema "extensions" does not exist` means that PostGIS is in another schema than in the source.

Compare the row counts with those of the backup. `diff` must print nothing:

```bash
psql -XqAt -o restored.counts -f counts.sql
diff openconditions.counts restored.counts
```

### 3. Start the services in order

Use the version that made the backup, or a later one. Give every service the original instance id and secrets key.

1. **If you use federation**, put the latest registry cache back. After a physical restore, also run `DELETE FROM conditions.federation_journal;`. A dump needs no such step, because the service notices the new database and logs `journal epoch … started: database-replaced`. The [federation guide](federation-onboarding.md#restoring-or-moving-the-database) explains why.
2. **Start the primary ingest service** and wait until it is healthy. It applies the migrations a later version adds and grants the other roles their access.
3. **[Repeat what was decided after the backup](#after-the-restore)**, before the services that act on it start.
4. **Start the heavy-feeds process, contributions and federation**, whichever you use. If you start them earlier, they wait for ingest.

Never remove a row of `instance_identity` or `secrets_key_check` to get past an error at this point. The error means that the service was given another id or key than the one the data was written with.

### After the restore

**Decisions.** The backup does not know what was decided after it was made. Repeat the [erasures](federation-gdpr.md), the reporters deleted by hand and the blocks added since. Before federation starts, run the erasures from its image in a one-off container with the service's settings: `node dist/admin.js erase <situation|feature|offer> <recordId>`. Keep a record of these requests outside the database, or you will not know which ones to repeat.

**Archive.** The database remembers which erasures the archive files are already free of. An archive copied before such an erasure still holds the record, and the nightly build would never look at it again. If you put archive files back, or are not sure, have the next build check every file against every erasure in force:

```sql
DELETE FROM conditions.archive_erasure;
```

Do not serve the restored files before that build has run. The build only knows erasures that are still [in force](archive.md#nightly-build). Remove older erased records from the files by hand, or leave out the nights that hold them.

**Raw payloads.** If the raw directory was not restored, or is older than the database, the index names files that are gone. In the primary ingest container, list them and then mark them evicted. Do this only when you are sure that the files are lost, not just unmounted:

```bash
node dist/raw.js forget-missing
node dist/raw.js forget-missing --apply
```

**State directory.** Keep the remote catalogue. If `cruscotto-italia-client/lease` was copied with it, the feeds of Cruscotto Italia wait for a process that no longer exists. With every process that shares the directory stopped, remove `lease` and keep `budget.json`.

**Feed logins.** Providers can replace a refresh token each time it is used, so the restored one may no longer be accepted. Check with `node dist/feed-auth.js status` in the ingest container and log in again where needed.

## Upgrading

Read the [release notes](release-notes) of every version between yours and the new one. Databases from before 0.9.0 [cannot be upgraded](database-migrations.md#the-baseline).

1. Stop every OpenConditions service, the primary ingest service last.
2. Back up the database as above, and note the version you are leaving.
3. Start the primary ingest service on the new version, and wait until it is healthy. It applies all pending migrations in one transaction. If one fails, the schema stays as it was.
4. Start the other services on the same version.
5. Check that poll times advance on `GET /feeds/status`.

This order works for every supported upgrade. The [rolling handover](../services/ingest/README.md#rolling-deployments) avoids the interruption, but only between versions with the same schema, catalogue and stored formats, since it applies no migration. To see whether a version adds migrations, compare the entries it ships with the number the database has applied:

```bash
docker run --rm --entrypoint cat <ingest image> dist/drizzle/meta/_journal.json
psql -XAt -c 'SELECT count(*) FROM conditions.__drizzle_migrations'
```

### Going back

Migrations only go forward: there is no command that undoes one. What going back takes depends on how far the upgrade got.

| Situation                                                | How to go back                                                                                                                              | What you lose                        |
| -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------ |
| A migration failed                                       | Start the old image again. The transaction left the schema and the migration history as they were.                                          | Nothing                              |
| The new version added no migration                       | Check its release notes for changes to stored data. If there are none, stop the services and start the old image.                           | Nothing                              |
| The new version applied a migration, or you are not sure | Stop every service, [restore](#restoring) the backup made before the upgrade in place, then start the old image with the original settings. | Everything written since that backup |

The last row applies unless the release notes say that the old version can use the new schema. What you lose there includes crowd reports, readings and erasures, so go through the steps [after the restore](#after-the-restore) as well. Peers keep what they received in the meantime until [their comparison with this instance](federation-onboarding.md#restoring-or-moving-the-database) has run. If you may need the newer data, back up the upgraded database before you replace it. Only the new version can use that second backup.

**Nothing stops you from starting an old image on a newer schema.** It finds no migration of its own to apply, starts and reports healthy, but it can misread or miswrite data in a format it does not know. A healthy status is therefore no proof that going back was safe.

## Rehearsing a restore

Practise on a separate database server, with copies of the volumes, before you need it. The restored copy has the real identity and secrets of your instance, so keep it from acting as the instance:

- **Leave federation off.** An enabled service would sign as your instance and contact its peers.
- **Poll one feed that needs no credentials**, by setting `OPENCONDITIONS_INGEST_FEEDS` to its id. A second instance would otherwise use up providers' request limits, and could spend a refresh token that the real one still needs.
- **Do not expose it publicly.**

Then follow the restore, and check that:

1. the restore exits with 0, and the row counts are the same;
2. ingest does not start with a wrong instance id (`InstanceIdMismatchError`), nor with a wrong secrets key. Try both before you start it properly, and only on this copy;
3. ingest becomes healthy with the original id and key, and contributions does after it;
4. `GET /situations/<id>` or `GET /features/<id>` returns a record that you know from the source;
5. the feed's next poll succeeds, with a new `last_network_success_at` in `conditions.source_status`.

Note the date, the versions and how long it took, then delete the copy and its secrets.

`services/ingest/src/__tests__/backup-restore.integration.test.ts` runs the SQL and the restore command of this guide on a populated database, so that they keep working as the schema changes.
