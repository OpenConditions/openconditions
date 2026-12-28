# Standalone deployment with Docker Compose

Run OpenConditions without OpenMapX on a Linux amd64 host with Docker Compose 2.24 or later. The example starts ingest and a bundled PostGIS database. You can also [use an external database](#a-database-of-your-own). Under OpenMapX, follow [its installation guide](../../README.md#using-openconditions-with-openmapx).

Use the files from a release tag that includes the database preparation command. **The current 0.12.0 ingest image lacks that command.** The files on `main` still pin the last release between releases. Check the first compatible release with [the published-image smoke test](#checking-the-deployment) before relying on it.

## First start

Copy `compose.yaml`, `compose.bundled.yaml` and `.env.example` from the same release into a private directory. Run the following commands there.

```bash
umask 077
cp .env.example .env
chmod 600 .env
```

Before you start, edit `.env` and clear any conflicting shell exports. Compose gives exported variables precedence over the file.

- Choose a lower-case DNS name you control for `OPENCONDITIONS_INSTANCE_ID`. Ingest [seals it in the database](../../README.md#the-instance-id) on first start. Keep the same id when restoring.
- Generate `OPENCONDITIONS_SECRETS_KEY` once with `openssl rand -hex 32`. Put a protected recovery copy somewhere separate from the database backup. A new key cannot decrypt the [stored grants and private keys](../../README.md#secrets-encrypted-at-rest).
- Run `openssl rand -hex 24` twice. Use different results for `POSTGRES_PASSWORD` and `OPENCONDITIONS_INGEST_PASSWORD`. The example builds both URLs from those passwords. Leave the optional service URLs present and empty until you need them.
- Set `OPENCONDITIONS_INGEST_FEEDS` to the [feed ids](../../feeds/README.md) to poll, separated by commas. The example selects one feed. Compose rejects a missing or empty value because ingest otherwise defaults to every feed. Use `*` only if you intend to poll them all.

Keep `COMPOSE_FILE=compose.yaml:compose.bundled.yaml` for the bundled database. Check that the services listed are `postgis`, `bootstrap` and `ingest`, then start them.

```bash
docker compose config --services
docker compose up --detach --wait
curl -fsS http://127.0.0.1:4100/status
```

Compose waits for PostGIS to accept connections over TCP. The one-shot `bootstrap` service then [prepares the database](../../docs/database-migrations.md#preparing-a-standalone-database) with the administrator login. If it fails, ingest cannot start. Read `docker compose logs bootstrap`, correct the settings and retry. A successful bootstrap means ingest can apply migrations and grant access to the other services. Wait for ingest's health check before sending traffic.

## A database of your own

Use an existing PostgreSQL 16 or later database with PostGIS available. Check the [administrator permissions and connection requirements](../../docs/database-migrations.md#preparing-a-standalone-database). A database on the Docker host is outside the container's `localhost`.

1. Set `COMPOSE_FILE=compose.yaml` in `.env`. Remove `POSTGRES_PASSWORD` and replace the example URLs with full URLs for the same database. Use `openconditions_ingest` for `OPENCONDITIONS_INGEST_DATABASE_URL` and a separate administrator for `OPENCONDITIONS_ADMIN_DATABASE_URL`. Percent-encode special characters in passwords.
2. Run setup once, including any optional service URLs. This command loads the override just for `bootstrap`. The `--no-deps` flag keeps the bundled database stopped.

   ```bash
   docker compose -f compose.yaml -f compose.bundled.yaml run --rm --no-deps bootstrap
   ```

3. Remove `OPENCONDITIONS_ADMIN_DATABASE_URL` from `.env` and the shell. Run `docker compose config --services` and check that neither `bootstrap` nor `postgis` appears. Start with `docker compose up --detach --wait`. The base file has no administrator secret or setup dependency.

Repeat manual setup when adding a database role. Restart ingest afterwards to refresh grants.

## Optional services

Add the profiles you need to `COMPOSE_PROFILES`, separated by commas. Stop the old stack before changing profiles or reassigning feeds, then start with `docker compose up --detach --wait`. These services wait for healthy primary ingest.

| Profile         | Service                                                                            | Settings                                                                                                             |
| --------------- | ---------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `heavy`         | [A second ingest process](../../services/ingest/README.md#a-second-ingest-process) | `OPENCONDITIONS_HEAVY_FEEDS`, which primary ingest excludes even when the profile is off                             |
| `contributions` | [Crowd reports](../../services/contributions-api/README.md)                        | `OPENCONDITIONS_CONTRIBUTIONS_DATABASE_URL`, `OPENCONDITIONS_GRANT_SECRET`, `OPENCONDITIONS_REVIEWER_TOKEN`          |
| `federation`    | [Exchange with peers](../../docs/federation-onboarding.md)                         | `OPENCONDITIONS_FEDERATION_DATABASE_URL` and the exchange settings in `federation.env`                               |
| `openlr`        | [OpenLR resolver](../../services/openlr-resolver/README.md)                        | `OPENCONDITIONS_OPENLR_DATABASE_URL` in `.env` and `OPENLR_RESOLVER_URL=http://openlr-resolver:4200` in `ingest.env` |

Before enabling OpenLR, [build the graph](../../services/openlr-resolver/README.md#building-the-graph) as its own owner and grant the [reader role](../../services/openlr-resolver/README.md#database-roles) access. Bootstrap manages neither role. Give only the reader URL to the resolver. It reads the secret file into its own process environment. Its image checks HTTP health without querying the graph, so try a known reference against your graph before enabling a feed that needs it.

## Other settings and feed credentials

Put non-secret service settings in optional files next to `compose.yaml`. Use `ingest.env` for both ingest processes, `contributions-api.env` for contributions and `federation.env` for federation. The generated settings take precedence.

Compose mounts secrets from `.env` under `/run/secrets` only in the containers that need them. Only bootstrap receives the administrator URL. Only PostGIS receives its password file. Do not pass `POSTGRES_PASSWORD` directly to the container alongside `POSTGRES_PASSWORD_FILE`. Keep the project directory and Docker access private. Avoid sharing `docker compose config --environment` output, which includes secret values.

For optional tokens, keys and [feed credentials](../../docs/feed-credentials.md), create `compose.secrets.yaml` and append `:compose.secrets.yaml` to `COMPOSE_FILE`. Keep just the entries you need in this example. Put the matching values in the protected `.env`. Give a feed credential to the process that polls that feed.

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

A secret source can also use `file: /absolute/path/to/key.pem` in place of `environment`. Check that the container's uid 1001 can read the file. Do not also put the raw value in a service's env file. After changing a secret, recreate the affected containers. Compose may reuse a container when only the secret contents change. Changing an existing database password also requires [updating the login](../../docs/database-migrations.md#preparing-a-standalone-database).

## Ports and data

The published host ports bind to loopback by default. Ingest uses 4100, contributions 4200 and federation 4300. The database, heavy process and OpenLR resolver have no host ports. Put a TLS reverse proxy in front of public routes and restrict trusted proxy settings to the actual proxy addresses.

| Volume              | Content                                                | Owner    |
| ------------------- | ------------------------------------------------------ | -------- |
| `postgis-data`      | The bundled database                                   | postgres |
| `ingest-data`       | Raw and nightly archives, the state of the ingest jobs | uid 1001 |
| `ingest-heavy-data` | The raw archive of the second ingest process           | uid 1001 |
| `federation-data`   | The registry cache                                     | uid 1001 |

`docker compose down` keeps named volumes. **`docker compose down --volumes` deletes them, including the bundled database.**

## Backing up and restoring bundled PostGIS

Follow the [backup and recovery guide](../../docs/backup-restore-upgrade.md) for the full inventory, including the secrets key, volumes and erasures. The bundled database has no host port. Use the client tools in the running `postgis` container for the database steps. These examples use its local socket as `openconditions_ingest`. If you require password authentication on that socket, provide a protected `PGPASSFILE` inside the container.

Save the guide’s `backup.sql` and `counts.sql` in a new private directory named `backup` under the Compose directory. From the Compose directory, run the following in a shell that stops on errors.

```bash
set -e
umask 077
ingest_db() {
  docker compose exec -T --user postgres -e PGUSER=openconditions_ingest -e PGDATABASE=openconditions postgis "$@"
}
work=$(ingest_db mktemp -d)
ingest_db sh -c 'cat > "$1/backup.sql"' sh "$work" < backup/backup.sql
ingest_db sh -c 'cat > "$1/counts.sql"' sh "$work" < backup/counts.sql
ingest_db sh -c 'cd "$1" && psql -XqAt -f backup.sql' sh "$work" > backup/openconditions.counts
ingest_db cat "$work/openconditions.dump" > backup/openconditions.dump
ingest_db rm "$work/backup.sql" "$work/counts.sql" "$work/openconditions.dump"
ingest_db rmdir "$work"
```

Check the counts and record the PostGIS schema as described in the guide. Move the backup off the host. If a command failed, discard partial files and check for a leftover temporary directory in the container.

### Restoring to a separate project

**Copying the directory alone reuses the original volumes.** The Compose file sets a fixed project name. Prepare a separate directory and, before running any Compose command there, give the new project an unused name in its own `.env`, for example `COMPOSE_PROJECT_NAME=oc-restore-test`. Clear any exported `COMPOSE_PROJECT_NAME` and avoid `-p`, which would override the file. On a shared host, also choose unused loopback ports for `OPENCONDITIONS_INGEST_LISTEN`, `OPENCONDITIONS_CONTRIBUTIONS_LISTEN` and `OPENCONDITIONS_FEDERATION_LISTEN`.

Bring over the `backup` directory and configure the original instance id, secrets key and all database roles the dump needs. Keep the target isolated from clients, peers and live feeds. Check the resolved project and database volume before starting anything. These commands use Python 3 to show only those names.

```bash
docker compose config --format json | python3 -c 'import json, sys; c = json.load(sys.stdin); print(c["name"], c["volumes"]["postgis-data"]["name"])'
docker compose ls --all
docker volume ls
```

For the example, expect `oc-restore-test` and `oc-restore-test_postgis-data`. If either name differs from what you chose or the project or any of its volumes already exists, stop and pick a fresh name. Do not remove any existing volumes.

Start only the database with `docker compose up --detach --wait postgis`. Follow the guide’s [database preparation steps](../../docs/backup-restore-upgrade.md#1-prepare-an-empty-database), using `docker compose run --rm --no-deps bootstrap` for the service roles. Leave ingest stopped.

Define `ingest_db` as above in the new project’s shell. Check the target with `docker compose ps` and `ingest_db psql -X -c '\conninfo'`. Confirm that `conditions` is empty before restoring.

```bash
set -e
umask 077
ingest_db pg_restore --dbname=openconditions --schema=conditions --exit-on-error --single-transaction < backup/openconditions.dump
ingest_db psql -XqAt -v ON_ERROR_STOP=1 < backup/counts.sql > backup/restored.counts
diff backup/openconditions.counts backup/restored.counts
```

If the counts differ, stop and investigate. Continue with [reconciliation while stopped](../../docs/backup-restore-upgrade.md#3-reconcile-the-restored-data-while-stopped) before starting any service or exposing the restored data.

## Updates

Read the release notes and keep a separate copy of the secrets key. With the old files and profiles, stop the optional services first, then primary ingest. Leave PostGIS running. Check `docker compose ps` to confirm that all writers have stopped before you [back up the database](#backing-up-and-restoring-bundled-postgis) and copy the service volumes.

A new PostgreSQL major version needs a dump and restore. For a compatible update, run `docker compose down` with the old files and profiles after the backup succeeds. Replace both YAML files from the same release, review the new example settings, then run `docker compose up --detach --wait`. See [rolling deployments](../../services/ingest/README.md#rolling-deployments) for the narrower conditions where handover is safe.

## Coolify

Coolify has not been tested here. Use only `compose.yaml` with an external database prepared outside Coolify. Never enter administrator credentials or `POSTGRES_PASSWORD` in the resource. Check that your installation preserves profile selection, per-service secrets, persistent volumes and health dependencies. If it injects resource variables into every container, use service-specific secret mounts or run plain Compose instead. Check the resulting mounts and environment names before supplying real credentials.

## Checking the deployment

`pnpm gen:compose` generates both files from the service manifests and the release's OpenLR image pin. CI checks them with `pnpm check:compose` and runs `scripts/smoke-compose.py` with the ingest archive it just qualified.

From a compatible release checkout, run `python3 scripts/smoke-compose.py --published` to test the published pins. It uses synthetic credentials, no published ports and an internal Docker network. It checks refusal, health, identity and stored data after replacing both containers in each database mode. The test removes its own volumes. It leaves optional profiles off.
