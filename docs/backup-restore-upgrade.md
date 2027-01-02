---
title: Backup, restore and upgrades
description: Save a standalone instance or only its setup, restore either in isolation, repeat later denials and erasures, and upgrade with a way back.
---

# Backup, restore and upgrades

There are two kinds of backup, and a standalone instance should have both.

- **The setup** is one small encrypted file with what you decided, such as approved feeds, entered credentials, blocks, erasures and the federation identity. It holds nothing that was collected and stays small however much your feeds send. [Export it](#save-the-setup) after each change. [Restoring it](#restore-the-setup) gives you the same instance, which then reads its feeds again.
- **The database and volumes** hold everything, including readings, histories and crowd reports that no feed can send again. [Back them up](#backing-up) as often as you can afford to lose that data. They grow with your feeds.

If you are recovering an instance now, [isolate the target before restoring](#restoring) a database backup, or [restore the setup](#restore-the-setup) if that is all you have. Before an [upgrade](#upgrading), save both and [rehearse a restore](#rehearsing-a-restore).

This guide covers standalone installations. With bundled PostGIS, use the [Compose commands](compose.md#backing-up-and-restoring-bundled-postgis) alongside it. If OpenMapX manages the database, follow [OpenMapX backup and restore](https://github.com/OpenMapX/openmapx/blob/main/docs/docs/administration/backup-and-restore.md).

Use PostgreSQL client tools at least as new as the server, version 16 or later. Set `PGHOST`, `PGPORT`, `PGDATABASE`, `PGUSER` and a protected `PGPASSFILE` for the target. Check these settings again whenever you switch databases.

## What to preserve

Besides both backups, keep the configuration that only your deployment has. Keep a protected log of erasures, reporter deletions, blocks and unblocks outside the database. Record the UTC time, action and target (record class and full ID, peer ID or reporter key ID) so you can replay later decisions.

| Data                                                                     | Where                                                  | If it is lost                                                                                                                                                  |
| ------------------------------------------------------------------------ | ------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Secrets key                                                              | Your configuration                                     | You need [new logins, issuer keys and a new federation identity](identity.md#if-the-key-is-lost-or-compromised).                                               |
| [Instance ID](identity.md#the-instance-id)                               | Your configuration, and sealed in the database         | Read it from `conditions.instance_identity`. Every service must be given that value.                                                                           |
| Recovery key                                                             | Apart from this host and from the setup export         | The exported setup cannot be opened. Make a new key and export again while the instance runs.                                                                  |
| Other settings, tokens, actor, peers and credentials the deployment sets | Your configuration                                     | Set them again. Peers must be pinned again from a trusted copy of their keys. The setup export names what was set, without secret values.                      |
| Approved feeds, their settings, your own feeds and entered credentials   | Database and setup export                              | Review each feed and enter each credential again.                                                                                                              |
| Federation keys, blocks, chosen origins and erasures                     | Database and setup export                              | Peers must pin a new identity. Replay blocks and erasures from your protected log.                                                                             |
| Crowd reports, votes and reporters                                       | Database                                               | Cannot be rebuilt.                                                                                                                                             |
| Provider logins and the federation journal                               | Database                                               | Log in again. Peers ask for new grants and read your sources again.                                                                                            |
| Record revisions, observation history and rollups                        | Database                                               | Past readings cannot be polled again.                                                                                                                          |
| Current feed records                                                     | Database                                               | The next successful polls bring them back, for feeds that still publish them.                                                                                  |
| Registry cache                                                           | Federation volume, `/data/registry`                    | [Establish trust in the registry again](federation-onboarding.md#restoring-or-moving-the-database). Not used without a registry.                               |
| Nightly archive                                                          | Ingest volume, `OPENCONDITIONS_ARCHIVE_DIR`            | Earlier nights cannot be rebuilt. The next build exports current records.                                                                                      |
| Raw payloads                                                             | Each ingest process's volume, `OPENCONDITIONS_RAW_DIR` | Past payloads can no longer be replayed. Serving and polling do not need them.                                                                                 |
| Importers as files (`importers/`)                                        | Each ingest volume, `OPENCONDITIONS_STATE_DIR`         | Written again from the database when needed.                                                                                                                   |
| How far the database had got (`database-mark-*.json`)                    | Each ingest volume, `OPENCONDITIONS_STATE_DIR`         | Written again. Ingest uses it to notice a database that went back in place. Don't rely on that, and [hold the instance yourself](#hold-the-instance-yourself). |
| Cruscotto Italia request budget (`cruscotto-italia-client/`)             | Each ingest volume, `OPENCONDITIONS_STATE_DIR`         | Also save `PUN_COORDINATION_DIR` if set. Losing the budget can cause a request during cooldown. See [the PUN notes](pun-qualification.md).                     |

Keep the configuration and secrets key apart from the database backup, and the recovery key apart from the setup export. Whoever has both can read the encrypted secrets. Protect the dump as you protect the database. It includes pseudonymous reporter keys and restricted records.

The OpenLR resolver's road graph is in its own `openlr` schema, which the dump below leaves out. [Build it again](https://github.com/OpenConditions/openconditions/blob/main/services/openlr-resolver/README.md) after a restore.

## Save the setup

Make a recovery key once. It encrypts the export and is never part of it or of the running service. Use another value than the secrets key.

```bash
umask 077
openssl rand -hex 32 > recovery-key
```

Keep the key in your password manager or another place away from both the host and the export. Then export the setup. With Compose, for example, run the following in a private directory. It copies the key into the container for the one command, fetches the file and removes both from the container again.

```bash
instance() { docker compose exec -T ingest node dist/instance.js "$@"; }
docker compose exec -T ingest sh -c 'umask 077; cat > /tmp/recovery-key' < recovery-key
instance setup export --out /tmp/setup --recovery-key /tmp/recovery-key --reason "weekly copy"
docker compose cp ingest:/tmp/setup "./setup-$(date +%F)"
docker compose exec -T ingest rm /tmp/setup /tmp/recovery-key
```

The command creates a new file and refuses to overwrite an existing one. It records the revision only after it has flushed the file, read it back and verified the digest and contents. If the receipt is unconfirmed, keep the file and check `instance setup status`. Use a new path for another attempt. The receipt covers the local file. Keep a verified copy off the host.

Check the copy before you rely on it. The command opens it with the key, compares it with this deployment and changes nothing. It lists what the file holds and what a restored instance would need again, such as logins and credentials that the deployment provides. With Compose, both files have to go into the container again for it. Replace the date with that of your copy.

```bash
docker compose exec -T ingest sh -c 'umask 077; cat > /tmp/recovery-key' < recovery-key
docker compose exec -T ingest sh -c 'umask 077; cat > /tmp/setup' < setup-2026-12-31
instance setup verify /tmp/setup --recovery-key /tmp/recovery-key
docker compose exec -T ingest rm /tmp/setup /tmp/recovery-key
```

Expect a line with the instance ID and revision. If the file does not fit this deployment, the command says `It cannot be restored here` with the reasons and exits with 1.

Export again when `instance setup status` shows a different revision. Also export after changes to trust, peer settings, blocks or erasures. These can leave the revision unchanged. Keep a separate, protected log of [restrictions](feeds.md#change-or-stop-a-feed) and when they took effect so you can [repeat them after a restore](#restore-the-setup).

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

A physical backup (`pg_basebackup`, a provider's snapshots or point-in-time recovery) can reduce data loss if you also retain the WAL needed for point-in-time recovery. It restores the whole server with its roles, and it cannot be restored to another major version. After restoring one, or a snapshot of the whole machine, always [hold the instance yourself](#hold-the-instance-yourself) before any service starts. Keep a logical dump as well before each upgrade.

### The volumes

Copy a volume while its service is stopped, or from a filesystem snapshot.

- Copy the federation volume whenever you use a registry. An older copy lacks part of the history that protects against a rollback, so keep the latest one.
- Copy the archive if you want to keep its earlier nights.
- Copy each state directory and any separate PUN coordination directory. Keep a record of which sources each ingest process polled and where it stored their files.
- Raw payloads are optional. The [default eviction target](configuration.md#storage-and-retention) is 10 GiB per process. Protected files can exceed it.

## Restoring

For a recovery drill, [isolate the rehearsal](#rehearsing-a-restore) and leave production running. For a real recovery, take the public API, peer endpoints and archive distribution offline, including direct routes, mirrors and cached copies you control. Stop all OpenConditions services, automatic restarts and other writers. Primary ingest serves records itself as soon as it starts. Keep the recovery network private and block outgoing peer traffic until you have replayed decisions, checked the archives and verified the restored data. Leave the old instance stopped when you switch over.

For a physical restore or a snapshot of the whole machine, recover it in isolation using your backup procedure and keep the services from starting with it. Check the recovery point, roles and database. Then [hold the instance yourself](#hold-the-instance-yourself) and go on with the checks before startup. The following two steps are for a logical dump.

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

**A restored instance is held.** A backup brings back feeds you denied, credentials you revoked and records you erased after it was taken. Until you [have it go on](#have-the-instance-go-on), the instance contacts no publisher and serves no reader, peer or map tile. OpenMapX holds it as part of its own restore. A dump that you restored into a new database is held by itself.

#### Hold the instance yourself

**After every physical restore, hold the instance before any service starts.** That includes a base backup, point-in-time recovery, and a snapshot of a database volume, a virtual machine or a whole server, also one that brought the state directories back. Such a database looks exactly like the one that was lost. If you start it without a hold, the instance polls feeds you denied since, serves records you erased since and can give peers a history that no longer fits theirs. Ingest notices a database that went back only if its state directory stayed where it was, so a snapshot of everything gives it no sign.

Give the time of the recovery point, and the name of the backup if it has one. With Compose, start only the database and run

```bash
docker compose up --detach --wait postgis
docker compose run --rm --no-deps -T ingest node dist/instance.js setup hold --backup nightly --taken-at 2026-12-31T04:00:00Z
```

Leave out the first command if your database runs elsewhere. Expect `OpenConditions is held`, with the time from which to repeat your decisions. If a service was faster and the instance is held already, the command adds the name and keeps the earlier of the two times. You can run it after a logical restore as well.

If a snapshot of a whole server starts its containers as it boots, disconnect the server from the network first. Stop the services as soon as it is up, then hold the instance.

#### Use the original release and identity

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

Replace `blocked` with `block <instanceId>`, `unblock <instanceId>` or `erase <situation|feature|offer> <recordId>` for each decision. Check `blocked` again. Replay each `lift <recordId>` too. Each [erasure](federation-gdpr.md#erase-and-verify) answers what was deleted, or that nothing was held and the record is kept out from now on. If you don't run federation, use `node dist/instance.js setup erased <recordId> --reason "<why>"` in a one-off ingest container. It takes several IDs, and erases all of them or none. `setup lift <recordId> --reason "<why>"` lifts one. Choose the [origin of a source](federation-onboarding.md#choose-or-switch-the-origin-of-a-source) again if it changed after the backup. Check the ID against the log when nothing was held.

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

Federation advertises files from `conditions.archive_file` without checking the disk. The backup includes that index, but placing the restored database on hold clears it. Keep the files private and confirm the index is empty.

If the index still contains rows, run `DELETE FROM conditions.archive_file;` as `openconditions_ingest` on the **restored target only**. This withdraws the manifest until a [complete build](archive.md#nightly-build) replaces it. It does nothing to copies on disk or at mirrors. With `ARCHIVE_CRON=off`, no build will run.

When ingest starts, it looks into every file it has not checked in this state, and takes out the [erased records](archive.md#erasures) the restored database knows of. So replay the later erasures first. Earlier dated files stay under the usual retention rules. Mirrors are yours to check against your log. Withhold any copy that still contains erased data.

#### Restore local state and check the provider cooldown

If a lease was copied, inspect `cruscotto-italia-client/lease/owner.json` in the state directory (or `lease/owner.json` under `PUN_COORDINATION_DIR` if set). Confirm that every process sharing the directory has stopped and no acquisition owns the lease. Check for a failed budget write and respect the latest provider cooldown. Repair any storage failure first. Only then remove the stale `lease` directory. Keep `budget.json`. If ownership or the cooldown is uncertain, leave those feeds stopped.

Nobody knows what was asked of publishers after the backup. When the instance goes on, each quota therefore counts as spent until it renews. This includes the daily volume of [JMA](jma-ingestion.md#if-updates-stop), as long as `OPENCONDITIONS_JMA_EGRESS_ID` is the one you used before.

#### Check the approved feeds

The dump holds the approvals as they were. Run `node dist/instance.js status` in a one-off ingest container with the restored database, for example with `docker compose run --rm --no-deps ingest`. It says from when the backup is. Compare the feeds with your own notes. [Deselect](feeds.md#change-or-stop-a-feed) each one you stopped since then and repeat each denial. Revoke credentials again that you had revoked or replaced, and enter the current ones. If a publisher withdrew importers since, import its current bundle.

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

Restore the latest trusted registry cache or [re-establish trust](federation-onboarding.md#restoring-or-moving-the-database). Holding the instance already requested a new journal epoch, also after a rollback in place. Federation begins it at its next start. A federation service that ran through the restore ends by itself within seconds, and its container starts it again. Keep the outbox, including its deletes.

If you set a [peer delivery budget](capacity.md), federation data delivery waits until midnight UTC after a restore. The backup cannot tell you how many bytes the original instance sent after the snapshot. Checks and erasure controls can still go through.

### 4. Verify privately before reopening

#### Have the instance go on

Start primary ingest with rolling handover disabled (`OPENCONDITIONS_INGEST_HANDOVER_MS=0`). It checks the schema and refreshes the other roles' grants. `GET /status` answers with HTTP 200 and `"recovery": "held"`, and every other request gets HTTP 503. If it isn't held, stop ingest and [hold the instance yourself](#hold-the-instance-yourself).

Check in `instance status` that every later denial, revocation, erasure and block is in and that no process of the earlier installation runs any more. Nothing else can check this, so the two options of the next command are your word for it.

```bash
instance setup resume --previous-stopped --restrictions-current --reason "checked against the log"
```

Before it lifts the hold, the command removes whatever the restored data holds of erased records, so that nobody can read them for a moment either. On a large database this takes some minutes. If it fails, it names the cause and the instance stays held. Fix the cause and run it again.

Polling starts a few minutes later. `instance setup status` shows which feeds were read since the restore.

#### Check the services

1. Check the provider accounts with `instance credentials`. A provider may have replaced a refresh token since the backup. [Log in again](credentials.md#log-in-to-an-account) where needed.
2. Start the heavy-feeds process and contributions if used, still privately. Check a known record and a successful poll as in [the rehearsal](#rehearsing-a-restore). Check that erased content and reporter data have not returned. A read by ID answers 404 for an erased record.
3. Before starting federation, [verify the four indexed files](archive.md#nightly-build) and all erasures in private. If rebuilding, wait for the job and check its logs for failed writes or erasure rewrites. To run without an archive, disable the job, confirm `conditions.archive_file` is empty and keep distribution off. Readers of the public outbox then have no snapshot for older changes.
4. Once these checks pass, start federation if used. Verify the new journal epoch in the logs before allowing peer traffic. Restore the public routes and archive distribution only for verified data. Check that peers read your sources again as described in the [federation guide](federation-onboarding.md#restoring-or-moving-the-database).

## Restore the setup

Use this when the database is lost and no backup of it can be restored, or when you want the same instance without its old data. Everything that feeds still publish comes back by itself. Past readings, archives, crowd reports and peers' event history do not.

Take the steps in this order. Until you resume the instance, it contacts no publisher, answers no reader or peer and takes no report. Every step is done on the host. The [administration API](administration-api.md) and OpenMapX's administration page show how far you are, but offer none of it, because the recovery key must never reach a browser and the services may not run yet.

1. **Stop the earlier installation for good**, including automatic restarts and replicas elsewhere. Two installations of one instance would spend the same provider quotas and answer peers with two histories. A peer that has seen the restored one refuses the other.
2. **Prepare an empty database and empty volumes.** Follow [database preparation](database-migrations.md#preparing-a-standalone-database) and leave ingest stopped. With Compose, [use a separate project](compose.md#restoring-to-a-separate-project) so that nothing of the old one is reused. Give the services the original instance ID and secrets key.
3. **Restore.** Use the image the instance ran, or a newer one. Put the export and the recovery key into a directory that the container user (UID 1001) can read.

   ```bash
   docker compose run --rm --no-deps -T -v "$PWD/recovery:/recovery:ro" ingest \
     node dist/instance.js setup restore /recovery/setup --recovery-key /recovery/recovery-key --reason "database lost"
   ```

   The command refuses a database or volume that holds anything, a damaged file, another instance's file and a wrong key. It prints what to supply again. If the instance had pinned an importer release that the image does not carry, add `--bundle` with [its bundle](importer-releases.md#get-a-release).

   Restore checks the workload against your limits and tries the required importers on this host, including those assigned to the heavy process. If the setup was restored but the release could not be installed, leave the instance on hold. Restarting primary ingest preserves the pin. Check the release number and digest in `instance status`. [Install the pinned release](importer-releases.md#install-it) if it is still trusted, or review and apply a replacement. Check that the release you chose is installed before resuming.

4. **Start primary ingest.** `GET /status` answers with `"recovery": "held"` and every other request with HTTP 503. Contributions and federation wait and report no health yet.
5. **Reconcile the log with the restored setup.** Start at the replay time printed by `setup verify`, including that instant. Check earlier requests still in progress at that time, even if they carry an older timestamp. If you cannot establish when a decision took effect or the clocks disagree, check the full log. Work in commit order and compare the final restrictions with the restored state before repeating missing actions. Keep the instance on hold if any decision is uncertain. Use `instance deny <feed> --reason "<why>"` and `instance credentials revoke <account> --reason "<why>"`. For each erased record run `instance setup erased <record id> --reason "<why>"`, which keeps it out whether a feed or a peer brings it. If the earlier instance had a [second ingest process](ingest.md#a-second-ingest-process), its volume can still hold raw files that may be kept no longer. `node dist/raw.js purge` lists them until that process has deleted them or you [confirm that the volume is gone](ingest.md#retire-the-worker). Repeat [peer and reporter blocks](#replay-erasures-and-blocks). If a publisher withdrew importers since, import its current bundle.
6. **Supply what the export could not hold.** Log in to the accounts it listed and set the deployment's credentials, tokens and federation peers again.
7. **Resume.** The two options are your confirmation of steps 1 and 5, which nothing else can check.

   ```bash
   instance setup resume --previous-stopped --restrictions-current --reason "checked against the log"
   ```

Resume repeats those checks before lifting the hold. A missing process checks its assignments when it starts. Check `instance status` for feeds still waiting. If a reader fails or the workload exceeds a limit, keep the hold in place, correct the problem or pause the affected feeds and try again.

The command prints when each feed can start again, and `instance setup status` shows it later. The earlier installation may have contacted a publisher just before it stopped. From the time you resume, each scheduled feed waits for its shortest endpoint interval or an hour, whichever is shorter, and at least the few minutes a request of the earlier installation can still take. Then it asks for what it needs. For example, weather warnings that are checked every five minutes return after about five minutes, even if their area shapes come from a monthly file. That file may then be requested once sooner than usual. After a restore from a database backup, a file that was requested shortly before the backup can take [up to an hour](ingest.md#startup-catch-up).

Some feeds wait longer. A feed whose publisher or account has a daily limit waits at least until the next day begins in UTC, because nobody knows how much was used. Italy's PUN register waits a full day for the request budget of its mirror.

`instance setup status` lists each product as `rebuilding`, `waiting` or `current` with the reason, and what is lost for good. While a product is `rebuilding`, an empty answer does not mean that nothing is happening. Peers get nothing of a source until it was read completely once, and the nightly archive waits up to seven days after resume for approved bulk feeds to return. A success from before a database restore does not count. After seven days the scheduler logs a warning if it builds a partial archive. Check the product list before relying on its coverage.

If the **secrets key** is lost as well, add `--without-sealed`. Restored feeds then wait for their credentials, and peers must [pin a new key](identity.md#if-the-key-is-lost-or-compromised).

An ordinary restart or update is no recovery. It keeps every key, position and history.

## Upgrading

For bundled PostGIS, follow the [Compose update order](compose.md#updates). Read the [release notes](https://github.com/OpenConditions/openconditions/tree/main/docs/release-notes) of every version between yours and the new one. A database created by 0.12.0 or an earlier release [cannot be upgraded](database-migrations.md#databases-of-earlier-releases).

1. Stop writes and automatic restarts. Stop the optional services and heavy worker, then [export and verify the setup](#save-the-setup). Stop primary ingest last.
2. Save the [backup set](#what-to-preserve), including a logical dump and the versions you are leaving. Close all connections that can use `conditions`, including idle pools, tile readers and operator sessions. Keep PostgreSQL running.
3. If the release notes specify a supported schema change, run the following command once with the **new** ingest image, the original instance ID and secrets key, and the ingest database login. Mount the setup file and its key read-only. This checkout has a fresh baseline only. It cannot convert earlier databases.

   ```bash
   node dist/instance.js setup migrate /backup/setup --recovery-key /keys/recovery-key --reason "scheduled upgrade"
   ```

   Wait for `Schema and setup verified`. The command checks the recorded export, current revision and protected rows, locks the tables and checks for other clients. It applies the pending migrations and records the decision together. If a client remains, drain it and retry. If the setup changed, export again with the original version before proceeding. After a lost reply, [check the journal](database-migrations.md#who-migrates) before retrying.

4. Start the new primary with `OPENCONDITIONS_INGEST_HANDOVER_MS=0`. Wait for a healthy `GET /status`. [Check service grants](database-migrations.md#preparing-a-standalone-database) before reconnecting clients.
5. Start the other services on the same version. Check that [poll times advance](feeds.md#check-the-result) and verify a known record.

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

After a format change, restore unless the release notes explicitly allow the older version to use the new schema and data. A restore can lose crowd reports, readings and erasures. If the backup is a physical one or a snapshot, [hold the instance](#hold-the-instance-yourself) first. Repeat the [checks before startup](#3-reconcile-the-restored-data-while-stopped). Peers keep what they received in the meantime until [their comparison with this instance](federation-onboarding.md#restoring-or-moving-the-database) has run. If you may need the newer data, back up the upgraded database before you replace it. Only the new version can use that second backup.

An older image leaves newer importers installed if it can run them. To return to its own, [go back to its release](importer-releases.md#go-back) before you change the image.

**A healthy old image does not prove a downgrade is safe.** Ingest checks the migration journal, but an older image can still misread a changed data format on the same schema.

## Rehearsing a restore

Practise on a separate database server with private copies of the volumes. Apply the shutdown and isolation steps to the rehearsal environment only. The copy has the real identity and secrets of your instance. Block public access.

- **Leave federation off.** An enabled service would sign as your instance and contact its peers.
- Before starting ingest, replace the copied configuration with one test feed. Use a [feed of your own](configuration.md#catalogue-overrides) with a distinct ID and a credential-free endpoint you control. Put it under `local` in [a configuration file](feeds.md#keep-the-selection-in-a-file) that selects only that ID, then preview and apply the file in a one-off container. Every other feed is deselected. Leave other ingest processes off. Allow outbound traffic only to the fixture and test database so the copy cannot spend a live refresh token or use a provider's request quota.

Follow the restore through private verification. Skip live provider logins and the step that enables federation.

1. Check that the restore exits with 0 and the row counts match.
2. On this copy only, try starting ingest with a different instance ID and then with a different secrets key. Expect `InstanceIdMismatchError` and a wrong-key error respectively. Neither attempt should open the HTTP listener.
3. Start ingest with the original ID and key. Check that `GET /status` says `"recovery": "held"` and that `GET /situations` gets HTTP 503, then [have the instance go on](#have-the-instance-go-on). Repeat the health check for contributions after starting it.
4. Read a known record with `GET /situations/<id>` or `GET /features/<id>`. Compare its content with the source. Check an erased ID too if available.
5. Confirm that the fixture feed's next poll succeeds. Check that `last_network_success_at` in `conditions.source_status` for that source is newer than the start of the rehearsal.

Note the date, the versions and how long it took, then delete the copy and its secrets.
