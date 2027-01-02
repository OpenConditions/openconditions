---
title: Protect your instance ID and secrets key
description: Choose a permanent name, keep the right key with your recovery materials and diagnose a mismatch before replacing anything.
---

# Protect your instance ID and secrets key

Before starting ingest, give all OpenConditions services that share a database the same ID and secrets key. Start primary ingest first. It records the ID and seals a check value with the key. A heavy worker exits if either is missing. Contributions and federation wait for these checks before serving requests.

## The instance ID

Choose a stable lower-case DNS name you control, such as `conditions.example.org`. Use letters, digits and interior hyphens, at most 63 characters per label and 253 in total. Set `OPENCONDITIONS_INSTANCE_ID` on each standalone service or `instanceId` in the [OpenMapX extension](openmapx.md).

Keep this ID when you change hosts or restore a backup. It forms part of record IDs (`oc:<class>:<instanceId>:<localId>`). Peers can hold copies and contributors sign votes over those IDs. Changing one database row cannot rename the instance.

If a service reports `InstanceIdMismatchError`, check which database it reached. Read the stored ID with the ingest login and correct the service setting.

```sql
SELECT instance_id FROM conditions.instance_identity;
```

If you chose the wrong ID for a new standalone installation, stop the services and start again on a fresh database. Keep any existing data until you have checked what you need to preserve. Under OpenMapX, the database also holds the map's own data. Never drop it to reset the extension.

## Secrets encrypted at rest

OpenConditions encrypts [provider credentials you enter](credentials.md), provider logins, crowd token issuer keys and federation private keys with AES-256-GCM. Each encrypted value belongs to a specific table, column and row. The key stays outside the `conditions` schema. A database dump still contains restricted records and contributor data. Protect both the dump and the key, and store them separately.

**Standalone.** Generate one key of 64 hexadecimal characters. For a service you launch yourself, run this once in a private directory. The subshell refuses to overwrite an existing regular file.

```bash
sh -c 'umask 077; set -C; openssl rand -hex 32 > secrets-key'
export OPENCONDITIONS_SECRETS_KEY_FILE="$PWD/secrets-key"
```

Use a file readable only by the service account, or provide the value as `OPENCONDITIONS_SECRETS_KEY`. The [Compose example](compose.md#first-start) mounts secrets from a protected `.env`. Save a separate recovery copy before the first start.

**OpenMapX.** The host generates `secretsKey` on installation, stores it encrypted in its vault and mounts it for each local OpenConditions service. To recover the key, keep the OpenMapX database backup and, separately, the host's recovery set including `infra/docker/secrets/secrets-key`. Follow [OpenMapX backup and restore](https://github.com/OpenMapX/openmapx/blob/main/docs/docs/administration/backup-and-restore.md).

## If a service refuses the key

Check the target database, mounted file, permissions and any nonempty environment variable overriding the file. A wrong key can fail on a stored grant or private key before ingest even reads `conditions.secrets_key_check`. Leave the check row intact. Restore the original key from the recovery set for this database and restart primary ingest before the other services.

### If the key is lost or compromised

**Replacing the key gives up everything the old one sealed.** Entered provider credentials and logins have to be given again. Crowd tokens issued earlier can no longer be redeemed. Federation makes a new identity, which your peers must verify and pin. The approvals, collected data, installed importer release, denials and revocations stay. A revoked account stays revoked.

Rule out a wrong database, file or variable first. If the key is known to others, also revoke the affected access at each provider and tell peers to distrust the old signing key. The steps are for Compose, from the project directory.

1. Stop every service and [back up the database](compose.md#backing-up-and-restoring-bundled-postgis). Keep older backups with the key they were made under.

   ```bash
   docker compose stop
   docker compose up --detach --wait postgis
   ```

   With a database of your own, leave out the second command.

2. Put a new key in `.env` as `OPENCONDITIONS_SECRETS_KEY`, made with `openssl rand -hex 32`. Store a copy away from the database backup.

3. Replace the key in the database. The command refuses while a service still runs, and if the database already has this key.

   ```bash
   instance() { docker compose run --rm --no-deps ingest node dist/instance.js "$@"; }
   instance setup rekey --discard-sealed --reason "the key was lost"
   ```

   It prints one command for each account whose credentials or login it gave up. Copy them. If it says that no feed works yet, [import the publisher's current bundle](importer-releases.md#get-a-release) once ingest runs.

4. Start ingest and check it.

   ```bash
   docker compose up --detach --wait ingest
   curl -fsS http://127.0.0.1:4100/status
   instance status
   ```

   Look for `status: ok` without `"importers": "halted"`. Feeds without a key are polled again. The others say which credentials they wait for.

5. Run the commands from step 3. `--access same` keeps the approvals of the account's feeds, so use it only for the same account with the same permissions. See [replace a credential](credentials.md#replace-a-credential).

6. Start the remaining services with `docker compose up --detach --wait`. Send peers the [new federation key](federation-onboarding.md) before exchange resumes.

7. Back up the database and [export the setup](backup-restore-upgrade.md#save-the-setup) again. Restoring an older backup needs the old key.

If the deployment provides credentials and you revoked them before, they stay refused. Once it provides new ones, confirm them with `instance credentials set <account> --access same --reason "<why>"` and no values.

For services you start yourself, stop them all, set the new key for each one and run `instance setup rekey` with the environment of primary ingest.

On OpenMapX, `openmapx ext remove openconditions` retains data. Reinstalling reuses the generated key. **Purging the retained extension deletes the entire OpenConditions schema**, including reports and history. Review [the separate purge step](https://github.com/OpenMapX/openmapx/blob/main/docs/docs/administration/community-extensions.md) first. Only use that option if you accept starting over and have accounted for outstanding erasures, blocked reporters and peers. A fresh install generates a new key. Reconnect provider accounts and establish peer trust again.
