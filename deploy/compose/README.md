# Standalone deployment with Docker Compose

Runs OpenConditions without OpenMapX: the ingest service and, by default, a PostGIS database beside it. Under OpenMapX, use [its own installation](../../README.md#using-openconditions-with-openmapx) instead.

You need Docker Compose 2.24 or later and a Linux amd64 host, the platform the service images are published for. Use the files of a release, not of `main`: the images are pinned by tag and digest to that release. Release 0.12.0 is the exception. Its image does not have the command that prepares the database, so this deployment starts with the release after it.

## First start

1. Copy `compose.yaml` and `.env.example` into a directory of their own, then make the settings file:

   ```bash
   cp .env.example .env && chmod 600 .env
   ```

2. Fill in `OPENCONDITIONS_INSTANCE_ID`, `OPENCONDITIONS_SECRETS_KEY`, both passwords and the [feeds](../../feeds/README.md) to poll. Choose the instance id with care: the first start seals it in the database ([why](../../README.md#the-instance-id)). Store the secrets key with your backups.

3. Start it and wait for the health check:

   ```bash
   docker compose up --detach --wait
   curl http://127.0.0.1:4100/status
   ```

The database starts first. The one-shot `bootstrap` service then [prepares it](../../docs/database-migrations.md#preparing-a-standalone-database), and ingest applies the migrations and starts polling. `bootstrap` runs again whenever you run `docker compose up` and changes nothing that is already right. If it stops, `docker compose logs bootstrap` says what to correct.

## A database of your own

The server needs PostgreSQL 16 or later with PostGIS available, and the database must exist.

1. In `.env`, remove `postgis` from `COMPOSE_PROFILES` and put your server's address in the two database URLs. `POSTGRES_PASSWORD` is then only a part of the administrator's URL.
2. Prepare the database, once and again when you add a service:

   ```bash
   docker compose run --rm --no-deps bootstrap
   ```

3. Remove the value of `OPENCONDITIONS_ADMIN_DATABASE_URL`, which nothing else uses, and start with `docker compose up --detach --wait`.

A server on the Docker host itself is not at `localhost` from inside a container.

## Optional services

Add the profile to `COMPOSE_PROFILES`, fill in its settings in `.env` and run `docker compose up --detach --wait`. With a database of your own, run `bootstrap` first.

| Profile         | Service                                                                            | Settings                                                                                                    |
| --------------- | ---------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| `heavy`         | [A second ingest process](../../services/ingest/README.md#a-second-ingest-process) | `OPENCONDITIONS_HEAVY_FEEDS`, which the first process then leaves alone                                     |
| `contributions` | [Crowd reports](../../services/contributions-api/README.md)                        | `OPENCONDITIONS_CONTRIBUTIONS_DATABASE_URL`, `OPENCONDITIONS_GRANT_SECRET`, `OPENCONDITIONS_REVIEWER_TOKEN` |
| `federation`    | [Exchange with peers](../../docs/federation-onboarding.md)                         | `OPENCONDITIONS_FEDERATION_DATABASE_URL`, and the service's own settings in `federation.env`                |

The OpenLR resolver is not included: it needs a road graph you build yourself. Set `OPENLR_RESOLVER_URL` in `ingest.env` if you [run one](../../services/openlr-resolver/README.md).

## Other settings and feed credentials

Every other setting of a service, [feed credentials](../../docs/feed-credentials.md) included, goes in an optional file next to `compose.yaml`: `ingest.env` (both ingest processes), `contributions-api.env` or `federation.env`. Protect these files like `.env`.

The database URLs, the secrets key and the contributions secrets reach the containers as files under `/run/secrets`, not as environment variables. `docker compose config` does not print them, but anyone who can use Docker on the host can read them.

Compose does not notice a secret whose value changed in `.env`. After correcting a password or replacing a token, run `docker compose up --detach --wait --force-recreate`. The secrets key is not one to replace this way: [what it encrypted](../../README.md#secrets-encrypted-at-rest) can then no longer be read.

## Ports and data

Each service listens on the host's loopback address only: 4100 for ingest, 4200 for contributions, 4300 for federation. Put a reverse proxy that ends TLS in front of what you publish, and set `TRUST_PROXY_CIDRS` in `ingest.env` so rate limits apply to the real clients. The database has no port on the host.

| Volume              | Content                                                | Owner    |
| ------------------- | ------------------------------------------------------ | -------- |
| `postgis-data`      | The bundled database                                   | postgres |
| `ingest-data`       | Raw and nightly archives, the state of the ingest jobs | uid 1001 |
| `ingest-heavy-data` | The raw archive of the second ingest process           | uid 1001 |
| `federation-data`   | The registry cache                                     | uid 1001 |

`docker compose down` keeps the volumes. `docker compose down --volumes` deletes them, database included.

## Updates

Back up the database, read the release notes, replace `compose.yaml` with the new release's and run `docker compose up --detach --wait`. The old process stops before the new one starts. The ingest README describes [rolling deployments](../../services/ingest/README.md#rolling-deployments), which this file does not use. A new major version of the bundled PostgreSQL needs a dump and restore, which the release notes will say.

## Coolify

The file does not depend on Coolify, and nobody has tested this deployment there yet, including whether Coolify applies `COMPOSE_PROFILES`. According to [its documentation](https://coolify.io/docs/applications/builds/docker-compose), create a Git-based Docker Compose application on a release tag with `/deploy/compose` as the base directory and `/compose.yaml` as the Compose location, then:

- enter the variables of `.env.example` as environment variables of the resource, with complete database URLs, and keep the empty ones;
- add feed credentials and other settings there too, since `ingest.env` is not in the repository;
- expect Coolify to give every container all of these variables, the administrator's URL included. With a database of your own, prepare it from another machine and leave that value empty.

## Changing `compose.yaml`

The file is generated from the `service.json` manifests. Change the manifests or `scripts/lib/compose-file.mjs`, then run `pnpm gen:compose`. CI runs `pnpm check:compose`, and `scripts/smoke-compose.py` starts the deployment with both kinds of database.
