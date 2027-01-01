---
title: Backup, restore and upgrades
description: Save a standalone instance, restore it in isolation, replay erasures and check whether you can return to an earlier release.
---

# Backup, restore and upgrades

If you are recovering an instance now, [isolate the target before restoring](#restoring). Before an [upgrade](#upgrading), [save the database and volumes](#backing-up) and [rehearse a restore](#rehearsing-a-restore).

This guide covers standalone installations. With bundled PostGIS, use the [Compose commands](compose.md#backing-up-and-restoring-bundled-postgis) alongside it. If OpenMapX manages the database, follow [OpenMapX backup and restore](https://github.com/OpenMapX/openmapx/blob/main/docs/docs/administration/backup-and-restore.md).

Use PostgreSQL client tools at least as new as the server, version 16 or later. Set `PGHOST`, `PGPORT`, `PGDATABASE`, `PGUSER` and a protected `PGPASSFILE` for the target. Check these settings again whenever you switch databases.

## What to preserve

Back up the `conditions` schema, the services' volumes and the configuration you keep yourself. Keep a protected log of erasures, reporter deletions, blocks and unblocks outside the database. Record the UTC time, action and target (record class and full ID, peer ID or reporter key ID) so you can replay later decisions.

| Data                                                                       | Where                                                  | If it is lost                                                                                                                               |
| -------------------------------------------------------------------------- | ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------- |
| Secrets key                                                                | Your configuration                                     | You need [new logins, issuer keys and a new federation identity](identity.md#if-the-key-is-lost-or-compromised).                            |
| [Instance ID](identity.md#the-instance-id)                                 | Your configuration, and sealed in the database         | Read it from `conditions.instance_identity`. Every service must be given that value.                                                        |
| Other settings, tokens, feed credentials, actor and peers                  | Your configuration                                     | Set them again. Peers must be pinned again from a trusted copy of their keys.                                                               |
| Approved feeds, their settings, your own feeds and the installed importers | Database, `instance export` prints the choices         | [Select the feeds from the exported file](feeds.md#keep-the-selection-in-a-file) and review each again. The image brings its own importers. |
| Crowd reports, votes, reporters and block lists                            | Database                                               | Cannot be rebuilt.                                                                                                                          |
| Federation keys, subscriptions, journal and erasures                       | Database                                               | Peers must pin a new identity. Replay erasures from your protected log.                                                                     |
| Record revisions, observation history and rollups                          | Database                                               | Past readings cannot be polled again.                                                                                                       |
| Current feed records                                                       | Database                                               | The next successful polls bring them back, for feeds that still publish them.                                                               |
| Registry cache                                                             | Federation volume, `/data/registry`                    | [Establish trust in the registry again](federation-onboarding.md#restoring-or-moving-the-database). Not used without a registry.            |
| Nightly archive                                                            | Ingest volume, `OPENCONDITIONS_ARCHIVE_DIR`            | Earlier nights cannot be rebuilt. The next build exports current records.                                                                   |
| Raw payloads                                                               | Each ingest process's volume, `OPENCONDITIONS_RAW_DIR` | Past payloads can no longer be replayed. Serving and polling do not need them.                                                              |
| Importers as files (`importers/`)                                          | Each ingest volume, `OPENCONDITIONS_STATE_DIR`         | Written again from the database when needed.                                                                                                |
| Cruscotto Italia request budget (`cruscotto-italia-client/`)               | Each ingest volume, `OPENCONDITIONS_STATE_DIR`         | Also save `PUN_COORDINATION_DIR` if set. Losing the budget can cause a request during cooldown. See [the PUN notes](pun-qualification.md).  |

Keep the configuration and secrets key apart from the database backup. Whoever has both can read the encrypted secrets. Protect the dump as you protect the database. It includes pseudonymous reporter keys and restricted records.

The OpenLR resolver's road graph is in its own `openlr` schema, which the dump below leaves out. [Build it again](https://github.com/OpenConditions/openconditions/blob/main/services/openlr-resolver/README.md) after a restore.

## Backing up

A logical dump includes one consistent snapshot of `conditions`, even while the services write. You can lose every change since that snapshot. Save roles, passwords, PostGIS settings, service volumes and configuration separately. The volume copies can come from different times, so [reconcile them before startup](#3-reconcile-the-restored-data-while-stopped).

### The database

Connect as `openconditions_ingest`, the schema owner. Save the two scripts below together in a new private directory for each backup. Run them there with `umask 077`. The first script writes the dump and counts the rows in the same snapshot. The counts help detect missing rows but cannot check their contents.

Save this as `backup.sql`.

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

Save this as `counts.sql`.

```sql
SELECT format('SELECT %L, count(*) FROM conditions.%I', relname, relname)
  FROM pg_class
 WHERE relnamespace = 'conditions'::regnamespace
   AND relkind IN ('r', 'p') AND NOT relispartition
 ORDER BY relname COLLATE "C"
\gexec
```

For bundled PostGIS, run [the container commands](compose.md#backing-up-and-restoring-bundled-postgis) instead of this command.

```bash
psql -XqAt -o openconditions.counts -f backup.sql
```

Save `openconditions.dump`, `openconditions.counts`, `counts.sql` and the versions of the running images together. Record the PostGIS schema. The restore needs the same one.

```sql
SELECT extnamespace::regnamespace FROM pg_extension WHERE extname = 'postgis';
```

Check that the backup command exited with 0 and that the counts of `source`, `situation`, `feature` and `observation` look right for your instance. A dump of the wrong database or schema can restore without any error.

A physical backup (`pg_basebackup`, a provider's snapshots or point-in-time recovery) can reduce data loss if you also retain the WAL needed for point-in-time recovery. It restores the whole server with its roles, and it cannot be restored to another major version. Keep a logical dump as well before each upgrade.

### The volumes

Copy a volume while its service is stopped, or from a filesystem snapshot.

- Copy the federation volume whenever you use a registry. An older copy lacks part of the history that protects against a rollback, so keep the latest one.
- Copy the archive if you want to keep its earlier nights.
- Copy each state directory and any separate PUN coordination directory. Keep a record of which sources each ingest process polled and where it stored their files.
- Raw payloads are optional. The [default eviction target](configuration.md#storage-and-retention) is 10 GiB per process. Protected files can exceed it.

## Restoring

For a recovery drill, [isolate the rehearsal](#rehearsing-a-restore) and leave production running. For a real recovery, take the public API, peer endpoints and archive distribution offline, including direct routes, mirrors and cached copies you control. Stop all OpenConditions services, automatic restarts and other writers. Primary ingest serves records itself as soon as it starts. Keep the recovery network private and block outgoing peer traffic until you have replayed decisions, checked the archives and verified the restored data. Leave the old instance stopped when you switch over.

For a physical restore, recover the whole cluster in isolation using your backup procedure. Check the recovery point, roles and database, then go to [the checks before startup](#3-reconcile-the-restored-data-while-stopped). The following two steps are for a logical dump.

### 1. Prepare an empty database

With bundled PostGIS, [choose a separate Compose project](compose.md#restoring-to-a-separate-project) before running any commands. Create a fresh database and keep the original intact. Check the host, database and user with `\conninfo` in `psql`. Inventory anything outside `conditions` that needs the data, such as reporting views, and arrange to recreate or reconnect it on the new target. The schema dump omits these objects.

**Dropping the schema with `CASCADE` can delete dependent objects in other schemas**, including views owned by other users. Do not reset a shared database in place. If you have to plan an in-place replacement, first inventory all dependencies, agree on downtime and reconstruction with their owners, and verify a restorable backup of the entire affected database. A dump of `conditions` alone cannot undo that deletion.

If your release includes `node dist/bootstrap.js`, you can use the [database preparation command](database-migrations.md#preparing-a-standalone-database) instead of the SQL below. On the fresh target, install PostGIS first if the source used a schema other than `public`. Supply URLs for every service role in the dump and arrange any additional grantees separately. Stop after bootstrap prepares the empty schema. **Do not start ingest before restoring the dump.** It would create the tables the restore needs to create.

For manual setup, install PostGIS as administrator in the same schema as on the source (here `extensions`). If PostGIS is in `public`, substitute `public` throughout and skip creating that schema. Skip installation if PostGIS is already there. Use `psql -X -v ON_ERROR_STOP=1` on the new target. Roles belong to the whole cluster. Every grantee in the dump must exist, including `openmapx_tiles_owner` if present. Skip `CREATE ROLE` for existing, verified service accounts. Omit a role and its settings only if neither your deployment nor the dump needs it. Stop if an account belongs to someone else. The [role settings](database-migrations.md#database-roles-and-grants) below apply only to this database.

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

Set passwords for new logins with `\password <role>` in `psql`. Leave existing passwords alone. Make sure only trusted roles can create objects on the search path.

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

Use the release that wrote the backup. Point each service and one-off command at the restored database. Supply the original instance ID and secrets key to the services that need them. Verify the [sealed ID and key](identity.md) against your configuration. Never delete rows from `instance_identity` or `secrets_key_check` to get past a mismatch.

#### Replay erasures and blocks

Replay decisions since the backup in order before starting any service. Keep affected data offline if you cannot account for a decision. Connect as `openconditions_ingest` with `psql -X -v ON_ERROR_STOP=1`. Check `\conninfo`. For a logical restore, first refresh the service grants.

```sql
SELECT conditions.grant_consumer_roles();
```

**Peers and records.** Run the federation image's [operator commands](federation-onboarding.md#operator-commands) as one-off processes with the original instance ID and the database login used by that release (`openconditions_federation` [since 0.10.0](https://github.com/OpenConditions/openconditions/blob/main/docs/release-notes/0.10.0.md)). With Compose and the federation login configured, check the peer blocks without starting ingest or the federation server.

```bash
docker compose run --rm --no-deps federation node dist/admin.js blocked
```

Replace `blocked` with `block <instanceId>`, `unblock <instanceId>` or `erase <situation|feature|offer> <recordId>` for each decision. Check `blocked` again. Expect `erased` or `already erased` for each [erasure](federation-gdpr.md), or the peers whose copies were erased. Choose the [origin of a source](federation-onboarding.md#choose-or-switch-the-origin-of-a-source) again if it changed after the backup. Resolve `not found` against the log and retained copies.

**Reporter keys.** Repeat [manual reporter deletions](crowd-reporting-limitations.md#retention-and-deletion) separately. Deleting a reporter leaves any block in place. To replay a block or unblock, enter `\prompt 'Reporter key ID: ' reporter_id` in interactive `psql` and supply the verified key ID. Repeat this for each decision.

For a **block**, also enter `\prompt 'Block time (UTC): ' blocked_at` and `\prompt 'Reason: ' reason` one at a time. Include the UTC offset in the timestamp. Leave the reason empty if none was recorded.

```sql
BEGIN;
SELECT pg_advisory_xact_lock(hashtextextended('reporter:' || :'reporter_id', 0));
INSERT INTO conditions.block_list (key_id, reason, created_at, created_by)
VALUES (NULLIF(:'reporter_id', ''), NULLIF(:'reason', ''), :'blocked_at'::timestamptz, 'operator')
ON CONFLICT (key_id) DO UPDATE SET reason = EXCLUDED.reason
RETURNING key_id;
UPDATE conditions.reporter SET status = 'blocked' WHERE key_id = :'reporter_id'
RETURNING key_id, status;
```

For an **unblock**, use this transaction instead.

```sql
BEGIN;
SELECT pg_advisory_xact_lock(hashtextextended('reporter:' || :'reporter_id', 0));
DELETE FROM conditions.block_list WHERE key_id = :'reporter_id' RETURNING key_id;
UPDATE conditions.reporter SET status = 'active' WHERE key_id = :'reporter_id'
RETURNING key_id, status;
```

Check the returned key and status before issuing `COMMIT;`. An absent reporter needs no status update. An already unblocked key has no block row to delete. On any unexpected result, run `ROLLBACK;` and investigate.

#### Check archived copies

Federation advertises files from `conditions.archive_file` without checking the disk. Restoring the database also restores that index, even if you lost every file. Keep the files private and [compare the four dated files with the index](archive.md#nightly-build).

If files are missing, you cannot verify the set or you plan to run without an archive, run `DELETE FROM conditions.archive_file;` as `openconditions_ingest` on the **restored target only**. This withdraws the manifest until a successful build replaces it. It does nothing to copies on disk or at mirrors. With `ARCHIVE_CRON=off`, no build will run. Erasures still rewrite the files that are there.

The database can also mark an erasure complete while an older file still contains the record. Clear the rewrite markers on the restored target so the next build checks again.

```sql
DELETE FROM conditions.archive_erasure;
```

The [nightly build](archive.md#nightly-build) checks only erasures still in force and dated files up to each erasure's day. Check retained nights, aliases and mirrors against your log. Withhold any copy that still contains erased data.

#### Restore local state and check the provider cooldown

If a lease was copied, inspect `cruscotto-italia-client/lease/owner.json` in the state directory (or `lease/owner.json` under `PUN_COORDINATION_DIR` if set). Confirm that every process sharing the directory has stopped and no acquisition owns the lease. Check for a failed budget write and respect the latest provider cooldown. Repair any storage failure first. Only then remove the stale `lease` directory. Keep `budget.json`. If ownership or the cooldown is uncertain, leave those feeds stopped.

For [JMA](jma-ingestion.md#if-updates-stop), restoring `conditions.jma_budget` can undo charges for bytes used or reserved since the snapshot. Before polling, account for every request from that public IP on the current UTC day, including reservations for failed transfers. Keep the same database and `OPENCONDITIONS_JMA_EGRESS_ID` across workers. If the restored totals might be low, **defer both `jp-jma-quakes` and `jp-jma-alerts` until the next UTC day**. Before you start ingest, pause both in a one-off container with `node dist/instance.js pause jp-jma-quakes jp-jma-alerts --reason "JMA budget after restore"`. Let them go on with `resume` the next day.

#### Check the approved feeds

The dump holds the approvals as they were. Ingest cannot know of a feed you stopped or denied since. Before the first start, run `node dist/instance.js status` in a one-off ingest container with the restored database, for example with `docker compose run --rm --no-deps ingest`. Compare the feeds with your own notes. [Deselect](feeds.md#change-or-stop-a-feed) each one you stopped since the snapshot and repeat each denial. If a publisher withdrew importers since, import its current bundle before you start polling.

#### Reconcile missing raw files

Restore and verify every primary and heavy-feed mount before deciding that any files are lost. Compare these keys with the files under **all** the raw directories, including volumes that held a source before it moved.

```sql
SELECT source_id, storage_key FROM conditions.raw_payload
 WHERE evicted_at IS NULL ORDER BY source_id, storage_key;
```

Skip cleanup if nothing is missing or a volume is unaccounted for. The index is shared, but `forget-missing` sees only one directory. A stopped process holds no feed claims to protect its files. Never run this cleanup without explicit source IDs. If a source spans volumes, first gather all of its surviving files under their storage keys in the directory you will check, or skip that source.

For example, suppose only `nl-ndw-events` lost files and all its surviving files are in the primary volume. Run this preview in a one-off ingest container with the primary role and `OPENCONDITIONS_RAW_DIR` pointing to that volume.

```bash
node dist/raw.js forget-missing nl-ndw-events
```

Replace the example ID in both commands. If the source and count match the losses you confirmed across all volumes, mark those entries evicted in the same container environment. Otherwise stop and check the mounts again.

```bash
node dist/raw.js forget-missing nl-ndw-events --apply
```

#### Restore peer trust and reset the journal epoch

Restore the latest trusted registry cache or [re-establish trust](federation-onboarding.md#restoring-or-moving-the-database). After a physical rollback, run `DELETE FROM conditions.federation_journal;` on the restored database before starting federation to request a new epoch. A logical restore to a fresh database normally triggers `database-replaced` automatically. If you cannot rely on detection, request the new epoch explicitly. Keep the outbox, including its deletes.

### 4. Verify privately before reopening

1. Start primary ingest with rolling handover disabled (`OPENCONDITIONS_INGEST_HANDOVER_MS=0`). Wait for `GET /status` to report healthy. Ingest runs migrations and refreshes the other roles' grants. Check feed logins with `node dist/feed-auth.js status` in the ingest container. A provider may have replaced a refresh token since the backup. Log in again where needed.
2. Start the heavy-feeds process and contributions if used, still privately. Check a known record and a successful poll as in [the rehearsal](#rehearsing-a-restore). Check that erased content and reporter data have not returned. A read by ID may still serve a tombstone without the erased content.
3. Before starting federation, [verify the four indexed files](archive.md#nightly-build) and all erasures in private. If rebuilding, wait for the job and check its logs for failed writes or erasure rewrites. To run without an archive, disable the job, confirm `conditions.archive_file` is empty and keep distribution off. Readers of the public outbox then have no snapshot for older changes.
4. Once these checks pass, start federation if used. Verify the new journal epoch in the logs before allowing peer traffic. Restore the public routes and archive distribution only for verified data. Check that peers read your sources again as described in the [federation guide](federation-onboarding.md#restoring-or-moving-the-database).

## Upgrading

For bundled PostGIS, follow the [Compose update order](compose.md#updates). Read the [release notes](https://github.com/OpenConditions/openconditions/tree/main/docs/release-notes) of every version between yours and the new one. Databases from before 0.9.0 [cannot be upgraded](database-migrations.md#the-baseline). If the upgrade includes [migration 0009](database-migrations.md#upgrading-observation-keys-and-public-fusion), coordinate observation ID support with peers and identify affected series before stopping the old version.

1. Stop every OpenConditions service, the primary ingest service last.
2. Save the [backup set](#what-to-preserve), including a logical dump and the versions you are leaving.
3. Start the new primary with `OPENCONDITIONS_INGEST_HANDOVER_MS=0`. It applies pending migrations in one transaction and then refreshes grants. Wait for a healthy `GET /status`. [Check service grants](database-migrations.md#preparing-a-standalone-database) and, for 0009, [verify the keys and fusion refresh](database-migrations.md#verify-migration-0009) before reconnecting clients.
4. Start the other services on the same version.
5. Check that [poll times advance](feeds.md#check-the-result) and verify a known record.

[Rolling handover](ingest.md#rolling-deployments) skips migrations. Use it only with matching schema, importer release and stored formats. To check the schema, set `INGEST_IMAGE` to the full target image reference, including its digest. Compare the last journal entry's `when` to the database timestamp. A match alone cannot establish compatibility.

```bash
docker run --rm --entrypoint cat "$INGEST_IMAGE" dist/drizzle/meta/_journal.json
psql -XAt -c 'SELECT max(created_at) FROM conditions.__drizzle_migrations'
```

### Going back

Migrations only go forward. Check the migration journal before going back. A startup error can happen after the transaction commits, for example when ingest refreshes grants.

| Situation                                                            | How to go back                                                                                                    | What you lose                        |
| -------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- | ------------------------------------ |
| The migration transaction rolled back                                | Start the old image again. The transaction left the schema and the migration history as they were.                | Nothing                              |
| The new version added no migration                                   | Check its release notes for changes to stored data. If there are none, stop the services and start the old image. | Nothing                              |
| The new version changed the schema or stored data, or you are unsure | Stop every service, [restore](#restoring) the pre-upgrade backup to a fresh database and use the old image.       | Everything written since that backup |

After a format change, restore unless the release notes explicitly allow the older version to use the new schema and data. For example, [compact readings](https://github.com/OpenConditions/openconditions/blob/main/docs/release-notes/compact-latest-readings.md) need the new decoder even if you roll back application images. A restore can lose crowd reports, readings and erasures. Repeat the [checks before startup](#3-reconcile-the-restored-data-while-stopped). Peers keep what they received in the meantime until [their comparison with this instance](federation-onboarding.md#restoring-or-moving-the-database) has run. If you may need the newer data, back up the upgraded database before you replace it. Only the new version can use that second backup.

An older image leaves newer importers installed if it can run them. To return to its own, [go back to its release](importer-releases.md#go-back) before you change the image.

**A healthy old image does not prove a downgrade is safe.** Bootstrap refuses a migration journal newer than the one in its image. Starting ingest directly can skip that check. The old code may start successfully and still read or write the new format incorrectly.

## Rehearsing a restore

Practise on a separate database server with private copies of the volumes. Apply the shutdown and isolation steps to the rehearsal environment only. The copy has the real identity and secrets of your instance. Block public access.

- **Leave federation off.** An enabled service would sign as your instance and contact its peers.
- Before starting ingest, replace the copied configuration with one test feed. Use a [feed of your own](configuration.md#catalogue-overrides) with a distinct ID and a credential-free endpoint you control. Put it under `local` in [a configuration file](feeds.md#keep-the-selection-in-a-file) that selects only that ID, then preview and apply the file in a one-off container. Every other feed is deselected. Leave other ingest processes off. Allow outbound traffic only to the fixture and test database so the copy cannot spend a live refresh token or use a provider's request quota.

Follow the restore through private verification. Skip live provider logins and the step that enables federation.

1. Check that the restore exits with 0 and the row counts match.
2. On this copy only, try starting ingest with a different instance ID and then with a different secrets key. Expect `InstanceIdMismatchError` and a wrong-key error respectively. Neither attempt should open the HTTP listener.
3. Start ingest with the original ID and key and check `GET /status`. Repeat the health check for contributions after starting it.
4. Read a known record with `GET /situations/<id>` or `GET /features/<id>`. Compare its content with the source. Check an erased ID too if available.
5. Confirm that the fixture feed's next poll succeeds. Check that `last_network_success_at` in `conditions.source_status` for that source is newer than the start of the rehearsal.

Note the date, the versions and how long it took, then delete the copy and its secrets.
