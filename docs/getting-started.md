---
title: Run one feed locally
description: Start a disposable PostGIS database, import Finnish road events and read your first situations from the API.
---

# Run one feed locally

This trial runs ingest on your computer and PostgreSQL in Docker. You approve one feed and it polls [Fintraffic / Digitraffic](https://www.digitraffic.fi/en/terms-of-service/) for Finnish road events. The publisher sees requests from your network. You need no account or API key. The result is a local HTTP API. For a map, see [OpenMapX](openmapx.md).

**Use a fresh shell and a disposable database.** The cleanup step deletes the database. For persistent data, first choose an [instance ID and recovery key](identity.md) and review [standalone deployment](compose.md). The Compose example needs a newer image than 0.12.0.

## Build the service

Use Bash with Git, Node.js 26 (see [`.nvmrc`](https://github.com/OpenConditions/openconditions/blob/main/.nvmrc)), pnpm 12.30.1, Docker, OpenSSL, curl and jq. Check that local ports 55432 and 4100 are free. Run the setup commands in one terminal.

```bash
git clone https://github.com/OpenConditions/openconditions.git
cd openconditions
pnpm install --frozen-lockfile
pnpm build
```

If you already have a checkout, start at `pnpm install` in its root. The remaining steps use the files built under `services/ingest/dist`.

## Prepare a temporary database

Generate separate passwords for PostgreSQL and ingest. Keep this shell open so you can stop the database by its container ID.

```bash
umask 077
trial=$(mktemp -d)
export POSTGRES_PASSWORD=$(openssl rand -hex 24)
ingest_password=$(openssl rand -hex 24)
db=$(docker run --rm -d -e POSTGRES_PASSWORD -e POSTGRES_DB=openconditions \
  -p 127.0.0.1:55432:5432 ghcr.io/baosystems/postgis:18-3.6)
docker exec "$db" pg_isready -h 127.0.0.1 -U postgres -d openconditions
```

Repeat the last command until it says `accepting connections`. If the container exits, check for a port conflict before continuing.

Give the [database preparation command](database-migrations.md#preparing-a-standalone-database) the administrator login once. The service itself uses the new `openconditions_ingest` role.

```bash
export DATABASE_URL="postgres://openconditions_ingest:$ingest_password@127.0.0.1:55432/openconditions"
OPENCONDITIONS_ADMIN_DATABASE_URL="postgres://postgres:$POSTGRES_PASSWORD@127.0.0.1:55432/openconditions" \
  node services/ingest/dist/bootstrap.js
```

Wait for `openconditions is prepared`. Pending migrations are expected here. If preparation fails, check both URLs and the database port before going further.

## Start ingest

Set up a name and key for this trial. Run this block once. Repeating the key generation would overwrite the key.

```bash
unset POSTGRES_PASSWORD ingest_password
openssl rand -hex 32 > "$trial/key"
export OPENCONDITIONS_SECRETS_KEY_FILE="$trial/key"
export OPENCONDITIONS_INSTANCE_ID=trial.localhost
export OPENCONDITIONS_ARCHIVE_DIR="$trial/archive"
export OPENCONDITIONS_RAW_DIR="$trial/raw"
export OPENCONDITIONS_STATE_DIR="$trial/state"
```

An instance contacts no publisher until you approve a feed. Review the Finnish one. This command only reads the catalogue.

```bash
node services/ingest/dist/feed-review.js fi-digitraffic-events
```

It shows the address, licence, credit and permitted uses. The last line sets `OPENCONDITIONS_INGEST_FEEDS` to an entry made for this instance. If you accept the terms, take that value and start ingest. The first start saves the instance ID and seals a check value with the key.

```bash
export OPENCONDITIONS_INGEST_FEEDS=$(node services/ingest/dist/feed-review.js --json \
  fi-digitraffic-events 2>/dev/null | jq -r .value)
HOST=127.0.0.1 node services/ingest/dist/index.js
```

Wait for `polling 1 feed(s): fi-digitraffic-events` and `listening on 127.0.0.1:4100`. For a permanent instance, [store the reviewed value](feeds.md#approve-feeds) in its configuration. Producing it on every start would approve changed terms unread.

## Check the first import

In a second terminal, check the server, then the feed.

```bash
base=http://127.0.0.1:4100
curl -fsS "$base/status"
curl -fsS "$base/feeds/status" | jq '
  .feeds[] | select(.id == "fi-digitraffic-events") |
  {acquisition, lastOutcome, lastNetworkSuccessAt, activeEvents, lastRejected}'
```

`status: ok` means the HTTP service is listening. `acquisition` should be `approved`. Give the first poll time to finish. If `lastNetworkSuccessAt` is null, repeat the second request after a minute. If it stays null, [check the poll result](troubleshooting.md).

```bash
curl -fsS "$base/situations?source=fi-digitraffic-events&limit=2" |
  jq '.records[] | {id, kind, status: .validity.status}'
```

You should see up to two events. A successful poll can also find no current events. Try [paging and filtering](api.md) while the service is running.

## Finish the trial

In the first terminal, press Ctrl+C and wait for ingest to exit. The next commands **delete the trial database and its key**. Use only the variables from this trial.

```bash
docker stop "${db:?missing trial container}"
rm -r "${trial:?missing trial directory}"
unset DATABASE_URL OPENCONDITIONS_SECRETS_KEY_FILE OPENCONDITIONS_INSTANCE_ID
unset OPENCONDITIONS_INGEST_FEEDS OPENCONDITIONS_ARCHIVE_DIR
unset OPENCONDITIONS_RAW_DIR OPENCONDITIONS_STATE_DIR db trial
```
