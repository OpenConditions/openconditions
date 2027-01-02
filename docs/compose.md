---
title: Deploy with Docker Compose
description: Configure a standalone instance with bundled or external PostGIS, select services and restore into a separate Compose project.
---

# Deploy with Docker Compose

**Check the ingest image before you start.** The 0.12.0 image lacks `dist/bootstrap.js` and `dist/instance.js`, which these files require. Without configuration it polls every feed. Both Compose ingest services refuse to start without the `instance` command, even when you supply the database. If the [Compose files](https://github.com/OpenConditions/openconditions/tree/main/deploy/compose) still pin 0.12.0, [run one feed from source](getting-started.md). For Compose, use both files from a [release](https://github.com/OpenConditions/openconditions/releases) that includes the command and [check its images](#checking-the-deployment).

Use Linux amd64 with kernel 5.9 or later and Docker Compose 2.24 or later. Check the kernel with `uname -r` on the host. Older ones, such as the 5.4 kernel Ubuntu 20.04 came with and those of many NAS systems, [run no importer](#if-no-importer-runs). A standalone instance needs ingest and PostgreSQL with PostGIS. The example runs both and sets an `8g` memory limit for ingest. Leave room for PostgreSQL and the host. For a database you already manage, follow [the external setup](#a-database-of-your-own). For a map, see [OpenMapX](openmapx.md).

## First start

Copy `compose.yaml`, `compose.bundled.yaml` and `.env.example` from the release's `deploy/compose` directory into a private directory. Use the example from that directory. The one in the repository root has different settings. Run the following commands in your project directory.

```bash
umask 077
cp .env.example .env
chmod 600 .env
```

Edit `.env` and clear any conflicting shell exports. Compose gives exported variables precedence over the file.

1. Choose a lower-case DNS name you control for `OPENCONDITIONS_INSTANCE_ID`. Ingest [seals it in the database](identity.md#the-instance-id) on first start. Keep the same ID when restoring.
2. Generate `OPENCONDITIONS_SECRETS_KEY` once with `openssl rand -hex 32`. Save a protected recovery copy separately from the database backup. A new key cannot decrypt [stored grants or private keys](identity.md#secrets-encrypted-at-rest).
3. Run `openssl rand -hex 24` twice. Use different results for `POSTGRES_PASSWORD` and `OPENCONDITIONS_INGEST_PASSWORD`. The example builds both URLs. Leave the optional service URLs present and empty.

For the bundled database, keep `COMPOSE_FILE=compose.yaml:compose.bundled.yaml`. Run `docker compose config --services`. Expect `postgis`, `bootstrap` and `ingest`. Then start the instance.

```bash
docker compose up --detach --wait
curl -fsS http://127.0.0.1:4100/status
```

Compose waits for PostGIS to accept TCP connections, then `bootstrap` [prepares the database](database-migrations.md#preparing-a-standalone-database) and exits. Ingest creates the tables and starts the API. If setup fails, run `docker compose logs bootstrap ingest`, correct the settings and retry.

Look for `status: ok` without `"importers": "halted"`, which means that [no importer runs](#if-no-importer-runs). The instance contacts no publisher yet. Now review the feeds you want, for example Finnish road events.

```bash
instance() { docker compose exec ingest node dist/instance.js "$@"; }
instance preview --approve fi-digitraffic-events --limit database=40GB
```

**Set a database limit before you collect anything large.** Ingest cannot see the disk under your database. Without a limit it keeps writing until the disk is full, and PostgreSQL then stops. Replace `40GB` with what the database may occupy. Leave room on the same disk for the write-ahead log, 4 GB by default, and for everything else that writes there. [Declare limits](capacity.md#declare-limits) explains the other limits.

Check the terms and requests it shows. To accept them, run the `instance apply` command it prints with your reason. The feed is polled without a restart. [Check its first poll](feeds.md#check-the-result). A healthy API can still have no records. The database keeps the approval across restarts and updates. [Review again](feeds.md#when-a-feed-needs-another-review) when `instance status` asks for it.

Once the instance does what you want, [save its setup](backup-restore-upgrade.md#save-the-setup). That small file brings back your approvals, credentials and identity if you lose the database.

### If no importer runs

Ingest starts one importer when it starts, also before you approve a feed, and checks with the kernel that it is contained. If that fails, `GET /status` adds `"importers": "halted"` and `instance status` prints the reason as `halted`. Ingest then asks no publisher and keeps serving what is stored. It stays healthy, because restarting it would not help. On a server you don't watch, [set an alert](monitoring.md#alerting-rules).

`importers need Linux 5.9 or later` asks for a newer kernel on the Docker host. An earlier one cannot say whether an importer is under a filter of its own, and ingest runs none it cannot check. Update the host and start ingest again. For any other reason, check that the container's security options allow seccomp filters and that the image is complete.

## A database of your own

Use an existing PostgreSQL 16 or later database with PostGIS available. Check the [administrator permissions and connection requirements](database-migrations.md#preparing-a-standalone-database). A database on the Docker host is outside the container's `localhost`.

1. Set `COMPOSE_FILE=compose.yaml` in `.env`. Remove `POSTGRES_PASSWORD` and `OPENCONDITIONS_INGEST_PASSWORD` and replace the example URLs with full URLs for the same database. Use `openconditions_ingest` for `OPENCONDITIONS_INGEST_DATABASE_URL` and a separate administrator for `OPENCONDITIONS_ADMIN_DATABASE_URL`. Percent-encode special characters in passwords.
2. Run setup once, including any optional service URLs. This command loads the override just for `bootstrap`. The `--no-deps` flag keeps the bundled database stopped.

   ```bash
   docker compose -f compose.yaml -f compose.bundled.yaml run --rm --no-deps bootstrap
   ```

3. Remove `OPENCONDITIONS_ADMIN_DATABASE_URL` from `.env` and the shell. Run `docker compose config --services` and check that neither `bootstrap` nor `postgis` appears. Start with `docker compose up --detach --wait`. The base file has no administrator secret or setup dependency.

When adding a database role, supply the administrator URL again, repeat manual setup and remove it. Restart primary ingest to refresh grants. Check [the API and a poll](getting-started.md#check-the-first-import) before opening access.

## Optional services

Stop the stack with its old profiles before changing services. In `.env` set `COMPOSE_PROFILES` to a comma-separated list, for example `heavy,contributions`. Set the corresponding variables. For contributions, generate the two secrets separately with `openssl rand -hex 32`. Each database URL needs the [matching service login](database-migrations.md#preparing-a-standalone-database).

| Profile         | Service                                                                                                          | Settings                                                                                                             |
| --------------- | ---------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `heavy`         | [A second ingest process](ingest.md#a-second-ingest-process)                                                     | None in `.env`. Assign feeds with `instance preview --role`. They wait while the profile is off                      |
| `contributions` | [Crowd reports](contributions.md)                                                                                | `OPENCONDITIONS_CONTRIBUTIONS_DATABASE_URL`, `OPENCONDITIONS_GRANT_SECRET`, `OPENCONDITIONS_REVIEWER_TOKEN`          |
| `federation`    | [Exchange with peers](federation-onboarding.md)                                                                  | `OPENCONDITIONS_FEDERATION_DATABASE_URL` and the exchange settings in `federation.env`                               |
| `openlr`        | [OpenLR resolver](https://github.com/OpenConditions/openconditions/blob/main/services/openlr-resolver/README.md) | `OPENCONDITIONS_OPENLR_DATABASE_URL` in `.env` and `OPENLR_RESOLVER_URL=http://openlr-resolver:4200` in `ingest.env` |

The bundled catalogue has no feed that requires OpenLR. For a source that needs it, [build the graph](https://github.com/OpenConditions/openconditions/blob/main/services/openlr-resolver/README.md#building-the-graph) as its own owner and grant the [reader role](https://github.com/OpenConditions/openconditions/blob/main/services/openlr-resolver/README.md#database-roles) access. Bootstrap manages neither role. Give only the reader URL to the resolver. It reads the secret file into its own process environment. Its image checks HTTP health without querying the graph, so try a known reference against your graph before enabling a feed that needs it.

With an external database, repeat manual setup for new roles. Start with `docker compose up --detach --wait`. All four services wait for healthy primary ingest. Check `docker compose ps` and verify each service separately.

## Other settings and feed credentials

Put non-secret service settings in optional files next to `compose.yaml`. Use `ingest.env` for both ingest processes, `contributions-api.env` for contributions and `federation.env` for federation. The generated `environment` entries take precedence. Check [ingest settings](configuration.md) before changing any shared value.

Compose mounts secrets from `.env` under `/run/secrets` only in the containers that need them. Only bootstrap receives the administrator URL. Only PostGIS receives its password file. Do not pass `POSTGRES_PASSWORD` directly to the container alongside `POSTGRES_PASSWORD_FILE`. Keep the project directory and Docker access private. Avoid sharing `docker compose config --environment` output, which includes secret values.

Most [provider credentials](credentials.md#enter-a-credential) need no file here. Enter them in the running instance. For optional tokens and keys, and for provider credentials you prefer to keep in your own secret store, create `compose.secrets.yaml` and append `:compose.secrets.yaml` to `COMPOSE_FILE`. Keep just the entries you need in this example. Put the matching values in the protected `.env`. Give a provider credential to the process that polls its feeds.

```yaml
services:
  ingest:
    environment:
      OPENCONDITIONS_OPERATOR_TOKEN_FILE: /run/secrets/operator-token
      AU_NSW_TFNSW_API_KEY_FILE: /run/secrets/nsw-key
    secrets: [operator-token, nsw-key]
  federation:
    environment:
      OPENCONDITIONS_FEDERATION_CLIENT_CERT_FILE: /run/secrets/client-cert
      OPENCONDITIONS_FEDERATION_CLIENT_KEY_FILE: /run/secrets/client-key
    secrets: [client-cert, client-key]
secrets:
  operator-token:
    environment: OPENCONDITIONS_OPERATOR_TOKEN
  nsw-key:
    environment: AU_NSW_TFNSW_API_KEY
  client-cert:
    environment: OPENCONDITIONS_FEDERATION_CLIENT_CERT
  client-key:
    environment: OPENCONDITIONS_FEDERATION_CLIENT_KEY
```

A secret source can also use `file: /absolute/path/to/key.pem` in place of `environment`. Check that the container's UID 1001 can read the file. Do not also put the raw value in a service's env file. After changing a secret, recreate the affected containers, for example with `docker compose up --detach --wait --force-recreate --no-deps ingest` for an already prepared instance. Compose may reuse a container when only the secret contents change. Changing an existing database password also requires [updating the login](database-migrations.md#preparing-a-standalone-database).

## Container restrictions

The files drop every Linux capability, forbid gaining privileges and limit each container to 512 processes and threads. The bundled database keeps the few capabilities it needs to hand its volume to its own user when it starts. Keep these entries in your own variant. The [importers' containment](importer-releases.md#install-it) needs no capability and works with them. Don't set `read_only`: Compose can't place secrets from `.env` in such a container.

## Ports and data

The published host ports bind to loopback by default. Ingest uses 4100, contributions 4200 and federation 4300. The database, heavy process, OpenLR resolver and the optional [administration API](administration-api.md) have no host ports. For public access, [put a TLS proxy in front of the API](reverse-proxies.md) and trust only the actual proxy addresses.

| Volume              | Content                                            | Owner    |
| ------------------- | -------------------------------------------------- | -------- |
| `postgis-data`      | The bundled database                               | postgres |
| `ingest-data`       | Raw payloads, nightly archive and job state        | uid 1001 |
| `ingest-heavy-data` | Raw payloads and local state of the second process | uid 1001 |
| `federation-data`   | Registry cache                                     | uid 1001 |

`docker compose down` keeps named volumes. **`docker compose down --volumes` deletes them, including the bundled database.**

## Tuning the bundled database

The bundled server starts with three settings that suit feeds rewriting many rows every few minutes. Change any one of them in `.env` and run `docker compose up --detach --wait postgis`, which restarts the database. Leave `fsync`, `full_page_writes` and `synchronous_commit` at their PostgreSQL defaults. Turning them off can corrupt the database or lose accepted polls in a crash.

| Variable                                     | Default | Effect                                                                                                                                              |
| -------------------------------------------- | ------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `OPENCONDITIONS_POSTGRES_WAL_COMPRESSION`    | `zstd`  | Compresses whole pages in the write-ahead log for some processor time. Accepts `off`, `pglz`, `lz4` or `zstd`. Table and index writes stay the same |
| `OPENCONDITIONS_POSTGRES_CHECKPOINT_TIMEOUT` | `15min` | Longest time between checkpoints. A longer interval writes a page that changes with every poll less often, and makes recovery after a crash longer  |
| `OPENCONDITIONS_POSTGRES_MAX_WAL_SIZE`       | `4GB`   | Log size that brings the next checkpoint forward. Leave at least this much free space on the volume in addition to the data                         |

If the PostGIS log says that checkpoints occur too frequently, the log fills before the timeout. Raise the size if the disk has room. An external database keeps its own settings. To compare a change on your workload, [measure the writes](https://github.com/OpenConditions/openconditions/blob/main/docs/observation-write-load.md#compare-a-running-installation) with everything else unchanged.

## Backing up and restoring bundled PostGIS

This section is about the whole database. To keep only what you decided, [save the setup](backup-restore-upgrade.md#save-the-setup). Follow the [backup and recovery guide](backup-restore-upgrade.md) for the full inventory, including the secrets key, volumes and erasures. If you go back to a snapshot of the `postgis-data` volume or of the whole server instead of a dump, [hold the instance yourself](backup-restore-upgrade.md#hold-the-instance-yourself) before any service starts. The bundled database has no host port. Use the client tools in the running `postgis` container for the database steps. These examples use its local socket as `openconditions_ingest`. If you require password authentication on that socket, provide a protected `PGPASSFILE` inside the container.

Save [`backup.sql` and `counts.sql`](backup-restore-upgrade.md#the-database) in a new private directory named `backup` under the Compose directory. From the Compose directory, run the following in a shell that stops on errors.

```bash
set -e
umask 077
ingest_db() {
  docker compose exec -T --user postgres -e PGUSER=openconditions_ingest -e PGDATABASE=openconditions postgis "$@"
}
work=$(ingest_db mktemp -d)
sed 's/ --file=openconditions.dump//' backup/backup.sql | ingest_db sh -c 'cat > "$1/backup.sql"' sh "$work"
ingest_db sh -c 'cat > "$1/counts.sql"' sh "$work" < backup/counts.sql
ingest_db sh -c 'cd "$1" && psql -XqAt -o openconditions.counts -f backup.sql' sh "$work" > backup/openconditions.dump
ingest_db cat "$work/openconditions.counts" > backup/openconditions.counts
ingest_db rm "$work/backup.sql" "$work/counts.sql" "$work/openconditions.counts"
ingest_db rmdir "$work"
```

The dump goes straight to the host and takes no room in the container. It can still be large, so check the free space under `backup` first, or make `backup` a directory on another disk.

Check the counts and record the PostGIS schema as described in the guide. Move the backup off the host. If a command failed, discard partial files and check for a leftover temporary directory in the container.

### Restoring to a separate project

**Copying the directory alone reuses the original volumes.** The Compose file sets a fixed project name. Prepare a separate directory and, before running any Compose command there, give the new project an unused name in its own `.env`, for example `COMPOSE_PROJECT_NAME=oc-restore-test`. Clear any exported `COMPOSE_PROJECT_NAME` and avoid `-p`, which would override the file. On a shared host, also choose unused loopback ports for `OPENCONDITIONS_INGEST_LISTEN`, `OPENCONDITIONS_CONTRIBUTIONS_LISTEN` and `OPENCONDITIONS_FEDERATION_LISTEN`.

Bring over the `backup` directory and configure the original instance ID, secrets key and all database roles the dump needs. Keep the target isolated from clients, peers and live feeds. For a [rehearsal](backup-restore-upgrade.md#rehearsing-a-restore), restrict outbound access before starting services. Check the resolved project and database volume before starting anything. These commands use Python 3 to show only those names.

```bash
docker compose config --format json | python3 -c 'import json, sys; c = json.load(sys.stdin); print(c["name"], c["volumes"]["postgis-data"]["name"])'
docker compose ls --all
docker volume ls
```

For the example, expect `oc-restore-test` and `oc-restore-test_postgis-data`. If either name differs from what you chose or the project or any of its volumes already exists, stop and pick a fresh name. Do not remove any existing volumes.

Start only the database with `docker compose up --detach --wait postgis`. Follow the guide’s [database preparation steps](backup-restore-upgrade.md#1-prepare-an-empty-database), using `docker compose run --rm --no-deps bootstrap` for the service roles. Leave ingest stopped.

Define `ingest_db` as above in the new project’s shell. Check the target with `docker compose ps` and `ingest_db psql -X -c '\conninfo'`. Confirm that `conditions` is empty before restoring.

```bash
set -e
umask 077
ingest_db pg_restore --dbname=openconditions --schema=conditions --exit-on-error --single-transaction < backup/openconditions.dump
ingest_db psql -XqAt -v ON_ERROR_STOP=1 < backup/counts.sql > backup/restored.counts
diff backup/openconditions.counts backup/restored.counts
```

If you restore the setup instead of a dump, skip these commands and [continue there](backup-restore-upgrade.md#restore-the-setup). If the counts differ, stop and investigate. Continue with [reconciliation while stopped](backup-restore-upgrade.md#3-reconcile-the-restored-data-while-stopped) before starting any service or exposing the restored data. For interactive SQL on the restored project, use `docker compose exec --user postgres postgis psql -X -U openconditions_ingest -d openconditions -v ON_ERROR_STOP=1`. Confirm the target again with `\conninfo`.

## Updates

Check [upgrade compatibility and rollback options](backup-restore-upgrade.md#upgrading). A database created by 0.12.0 or an earlier release [cannot be upgraded](database-migrations.md#databases-of-earlier-releases).

Keep a separate copy of the secrets key and [export the setup](backup-restore-upgrade.md#save-the-setup). With the old files and profiles, stop the optional services first, then primary ingest. Leave PostGIS running. Check `docker compose ps` to confirm that all writers have stopped before you [back up the database](#backing-up-and-restoring-bundled-postgis) and copy the service volumes.

A new PostgreSQL major version needs a dump and restore. The restored instance is then [held until you have it go on](backup-restore-upgrade.md#have-the-instance-go-on). For a compatible update, run `docker compose down` with the old files and profiles after the backup succeeds. Replace both YAML files from the same release and review the new example settings. The generated configuration disables [rolling handover](ingest.md#rolling-deployments).

1. If a release requires a [stopped schema migration](backup-restore-upgrade.md#upgrading), start only PostGIS and complete that step before starting ingest. A normal start refuses pending schema changes.
2. Run `docker compose up --detach --wait ingest` to start primary ingest and its dependencies.
3. Check `GET /status`, the ingest logs and `instance status`. The image [installs its own importer release](importer-releases.md#with-a-new-image). Feeds whose terms or requests changed [wait for a review](feeds.md#when-a-feed-needs-another-review).
4. Run `docker compose up --detach --wait` to bring up the enabled profiles. Check each service and confirm that [polls resume](feeds.md#check-the-result).

## Coolify

The Compose example is unverified on Coolify. Use only `compose.yaml` with an external database prepared outside Coolify. Never enter administrator credentials or `POSTGRES_PASSWORD` in the resource. Check that your installation preserves profile selection, per-service secrets, persistent volumes and health dependencies. If it injects resource variables into every container, use service-specific secret mounts or run plain Compose instead. Check the resulting mounts and environment names before supplying real credentials.

## Checking the deployment

From a compatible release checkout, run `python3 scripts/smoke-compose.py --published` to test the published pins. It uses synthetic credentials, no published ports and an internal Docker network. It approves no feed and checks refusal, health, identity and stored data after replacing both containers in each database mode. With `--image` or `--archive` it also approves one feed from inside the container, on a network without access to the publisher. The test removes its own volumes. It leaves optional profiles off.
