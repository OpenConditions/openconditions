---
title: Protect your instance ID and secrets key
description: Choose a permanent name, keep the right key with your recovery materials and diagnose a mismatch before replacing anything.
---

# Protect your instance ID and secrets key

Before starting ingest, give all OpenConditions services that share a database the same ID and secrets key. The first ingest process to start, including a heavy worker, records the ID and seals a check value with the key. Start primary ingest first. Contributions and federation wait for these checks before serving requests.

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

**Replacing the key discards access to the old secrets.** There is no built-in re-encryption command. You enter every provider credential again. Previously issued crowd tokens can no longer be redeemed. Federation generates a new identity and peers must verify and pin the replacement key. Coordinate with them before resuming exchange. For a compromised key, revoke affected provider grants and withdraw trust in the old signing keys.

On a standalone instance, take these steps only after ruling out a configuration mismatch.

1. Isolate the instance, stop every writer and [back up the database](backup-restore-upgrade.md#backing-up). Check the target with `\conninfo` in `psql`. Keep older backups paired with their original recovery keys where available.
2. Generate a new key and configure it on every service. As the owner of the `conditions` schema, delete the rows in `conditions.provider_credential`, `conditions.oauth_grant`, `conditions.issuer_key`, `conditions.federation_instance_key` and `conditions.secrets_key_check` in a single transaction. This deletes all entered credentials, logins and private keys of the instance.
3. Start primary ingest with [handover disabled](ingest.md#rolling-deployments). Check `GET /status` and [enter the credentials and log in again](credentials.md). Start the remaining services and verify the replacement federation identity with peers before reconnecting.
4. Back up the recovered instance and store the new key separately. Restoring an older dump brings back the old encrypted rows.

On OpenMapX, `openmapx ext remove openconditions` retains data. Reinstalling reuses the generated key. **Purging the retained extension deletes the entire OpenConditions schema**, including reports and history. Review [the separate purge step](https://github.com/OpenMapX/openmapx/blob/main/docs/docs/administration/community-extensions.md) first. Only use that option if you accept starting over and have accounted for outstanding erasures, blocked reporters and peers. A fresh install generates a new key. Reconnect provider accounts and establish peer trust again.
