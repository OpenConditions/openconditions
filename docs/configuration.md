---
title: Configure ingest
description: Set service variables, select feed sources and check defaults for requests, storage, memory and scheduled jobs.
---

# Configure ingest

For a first installation, [start from source](getting-started.md), [use Compose](compose.md) or [install the OpenMapX extension](openmapx.md). The defaults below apply to the ingest process. A host or image can set different values.

## Where to set a variable

- **From source**, export variables in the shell that starts ingest. The [example environment](https://github.com/OpenConditions/openconditions/blob/main/.env.example) lists common settings. Copying that file alone does not set the process environment.
- **With Compose**, set variables from the deployment template in the project's private `.env`. Put other non-secret options in `ingest.env`, shared by both ingest processes. Explicit `environment` entries in the generated files take precedence. [Mount secrets separately](compose.md#other-settings-and-feed-credentials) and recreate affected containers.
- **With OpenMapX**, use the service fields on the host as described below.

For database URLs, keys and tokens, a nonempty variable takes precedence over the file named by `<NAME>_FILE`. Use one method per secret. For provider credentials, setting both is refused. A configured but empty or unreadable database URL, secrets key or operator token file can prevent startup.

### Configuration under OpenMapX

Open **Admin → System → Services** and choose `openconditions-ingest` or `openconditions-ingest-heavy`. **Configuration** lists settings and their host variables. **Credentials** lists secret names. OpenMapX supplies the database login. Manage the permanent ID, crowd credits and generated keys in the [extension settings](openmapx.md). Approve feeds and give them to the heavy process with the [`instance` command](feeds.md#approve-feeds).

In the instance directory, run `chmod 600 infra/docker/.env` before editing the file. Enter each setting on its own line. Never interpolate a credential into another variable. For example, to increase the primary's rate limit, add `SERVICE_OPENCONDITIONS_INGEST_RATE_LIMIT_MAX=300` and run `openmapx services start openconditions-ingest`.

After adding, rotating or removing a credential there, run `openmapx services update openconditions-ingest`. This pulls the image and recreates the container, briefly interrupting requests. Substitute the heavy service ID if it uses the credential. Check **Logs** and the feed's next poll.

## Database and identity

| Variable                     | What to set                                                                                                                                                                                                           |
| ---------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `DATABASE_URL`               | A direct PostgreSQL connection as `openconditions_ingest`. In Compose, `OPENCONDITIONS_INGEST_DATABASE_URL` supplies this secret. See [database preparation](database-migrations.md#preparing-a-standalone-database). |
| `OPENCONDITIONS_INSTANCE_ID` | A stable lower-case DNS name.                                                                                                                                                                                         |
| `OPENCONDITIONS_SECRETS_KEY` | The same 64 hexadecimal characters on all services of this instance. [Store a recovery copy](identity.md) before first start.                                                                                         |

For a standalone server, size the [database pools](database-migrations.md#connection-budget) for every ingest process and any overlap during an update.

## Polling and feed selection

Which feeds the instance polls, how often, by which process and with which importers is no environment setting. The instance keeps it in its database, and you [preview and apply each change](feeds.md#approve-feeds). A new instance selects no feed and contacts no publisher.

| Variable                               | Default and effect                                                                                                                                        |
| -------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `OPENCONDITIONS_INGEST_ROLE`           | `primary` runs the API, polling and maintenance. `heavy` polls the feeds you [assign to it](ingest.md#a-second-ingest-process) and serves a health check. |
| `OPENCONDITIONS_OSM_MAXSPEED_FALLBACK` | Off. `true` lets the primary ask Overpass each night for speed limits near approved sensors without a speed baseline. This sends their locations.         |
| `OPENCONDITIONS_INGEST_HANDOVER_MS`    | `0`. Positive values skip migrations and grants. Use only for [compatible rolling deployments](ingest.md#rolling-deployments).                            |
| `OPENCONDITIONS_IMPORTER_TRUST_ROOT`   | The image's own root, if it carries one. Names a file with [another trust root](importer-releases.md#trust-another-publisher) for importer releases.      |
| `OPENCONDITIONS_IMPORTER_ORIGIN`       | The project's address. An HTTPS address `instance check` downloads [importer releases](importer-releases.md) from instead.                                |

An approval does not cover the [road graph import](routing.md#import-a-road-graph), which has its own setting and is off by default. Ingest asks for importer releases only when you run `instance check`. To restrict outgoing requests further, enforce a network policy on the host.

### Catalogue overrides

The feed catalogue is part of the installed [importer release](importer-releases.md). To add a feed or replace a definition on your instance, define it yourself. Your definition takes precedence over the release's for the same ID and stays when you update. Review URLs, rights and credentials first.

Write a file with the domain, the region and the feed as [a catalogue file](adding-feeds.md) would hold it.

```jsonc
{
  "domain": "roads",
  "region": "fi",
  "definition": {
    // one entry of the region file's "feeds", with its complete terms and endpoints
  },
}
```

Copy the file to where ingest can read it. Then preview the definition together with its approval and apply it. With Compose, for example, run

```bash
docker compose exec -T ingest sh -c 'cat > /tmp/feed.jsonc' < feed.jsonc
instance preview --define /tmp/feed.jsonc --approve fi-example-events
```

The preview names a malformed definition and the ID it goes by. Your definition cannot enable a feed the release disables, ask any of its endpoints more often, allow more requests a minute or a day than the release's definition or use a method its publisher forbids, such as [searching Canadian Datamart listings](provider-coverage.md#canadian-alerts-and-weather). Name credentials in it and never write a secret into it. Every address in it names its host in full and has no login, as [described for feeds](adding-feeds.md#credentials).

A definition of your own can use an account that the release already knows, such as a shared key. Its credentials then go to the hosts you write into it. Entered credentials are never shown, so a wrong host here is the way they could leak. The preview lists under `sends` which account goes to which hosts. For a host that no feed of the release sends this account to, the apply command needs `--accept-credential <account>=<host>`, which the printed command already contains. Accept it only if you trust that host with the account. The decision records it. The same goes for a feed's own account once it holds credentials.

`--undefine <feed>` removes it. If the release has a feed under that ID, its own definition applies again and needs a review where it differs.

A later image or importer release can lower what its definition allows or disable the feed. Yours is then in the way of the whole release, which [stays out](importer-releases.md#with-a-new-image) until you adapt or remove it.

### Credentials

Provider credentials need no environment variable. [Enter them in the instance](credentials.md), and both ingest processes use them without a restart. If you would rather keep them in your own secret store, each account in the image's catalogue also has [fixed variables](feed-credentials.md). An account supplied both ways is refused until one is gone.

For OpenStreetMap feeds, road imports and speed lookups, set `OVERPASS_URLS` to a comma-separated list of base or interpreter URLs in fallback order. Standalone ingest defaults to `https://overpass-api.de` and `https://overpass.kumi.systems`. A connection failure, timeout, HTTP 429 or 5xx can send the same query to the next server. Check that each may receive the requested area or sensor location.

OpenMapX supplies only the built-in OSM engines enabled on the host. It does not grant access to public servers. Reapply both ingest services after changing the selection. With no permitted destination, the query fails locally. Granted local interpreters accept direct POSTs without a private-host exception. Redirects from those requests are refused.

## HTTP access

| Setting                                                  | Default            | Effect                                                                                                                   |
| -------------------------------------------------------- | ------------------ | ------------------------------------------------------------------------------------------------------------------------ |
| `HOST`, `PORT`                                           | `0.0.0.0`, `4100`  | Listen on all IPv4 interfaces. Use `127.0.0.1` for a local process. Compose binds the published host port to loopback.   |
| `RATE_LIMIT_MAX`, `RATE_LIMIT_WINDOW_MS`                 | `120`, `60000`     | Public allowance per client. Costly routes and large answers [take more of it](api.md#stay-within-the-limits).           |
| `STREAM_MAX_CONNECTIONS`                                 | `100`              | Concurrent public situation streams, 4 per client. Additional attempts receive HTTP 503.                                 |
| `OPENCONDITIONS_ON_DEMAND_DEADLINE_MS`                   | `3000`             | How long an interactive search waits in milliseconds. A fetch in progress can finish after the response.                 |
| `OPENCONDITIONS_ON_DEMAND_CALLER_PER_MINUTE`             | `256`              | Requests to publishers per minute for one client address. Searches over this limit use stored data.                      |
| `OPENCONDITIONS_ON_DEMAND_PER_MINUTE`                    | `1024`             | Requests to publishers per minute across all interactive searches on this ingest process.                                |
| `OPENCONDITIONS_OPERATOR_TOKEN`                          | Unset              | Optional bearer token of at least 32 characters. Enables restricted reads and explicit interactive searches.             |
| `OPENCONDITIONS_ADMIN_PORT`, `OPENCONDITIONS_ADMIN_HOST` | Unset, `127.0.0.1` | Separate listener for the [administration API](administration-api.md) on primary ingest. Off without a port.             |
| `OPENCONDITIONS_ADMIN_TOKEN`                             | Unset              | Its own bearer token of at least 32 characters. Required with the port and refused if another secret has the same value. |

The operator token only reads. It opens no administration. Keep it out of public clients. A valid token bypasses the public HTTP allowance. It neither approves feeds nor starts a lookup by itself. With a token configured, a different bearer normally receives HTTP 401 and uses the public budget. With no token configured, even bearer requests read public data. Check `scope` in `GET /sources`. [Public exports](api.md) still enforce public restrictions. Keep `Vary: Authorization` and `Cache-Control: private, no-store` intact on operator responses.

Each [interactive search](api.md#when-a-read-contacts-a-publisher) can spend up to 128 publisher requests across its feeds and cells. Feed limits and both minute budgets above also apply. Clients sharing an IPv4 address or IPv6 /64 share one caller budget. Check [proxy settings](reverse-proxies.md) if unrelated callers share it.

On-demand fetches leave one of the API's database connections free for reads from storage, so keep `OPENCONDITIONS_DB_API_MAX` at 2 or more. The request log names the method and route. It leaves out the query, the record ID and the caller's address.

The limiter skips `/status` only. It counts IPv6 clients by /64 network. Without [`TRUST_PROXY_CIDRS` and `TRUST_PROXY_CHAIN_CIDRS`](reverse-proxies.md), ingest believes no forwarded address and all clients behind a reverse proxy share one limit. For a separate, private metrics listener, see [Prometheus](monitoring.md).

## Outgoing requests

| Setting                               | Default    | Effect                                                                                     |
| ------------------------------------- | ---------- | ------------------------------------------------------------------------------------------ |
| `OPENCONDITIONS_EGRESS_ALLOWED_HOSTS` | Empty      | Comma-separated private hosts trusted **for all feeds**. Grant access only when necessary. |
| `OPENCONDITIONS_MAX_FEED_BYTES`       | 536870912  | 512 MiB limit on response and decompressed bytes, unless overridden.                       |
| `OPENCONDITIONS_FETCH_TIMEOUT_MS`     | 60000      | Feed fetch timeout.                                                                        |
| `OPENCONDITIONS_MAX_REDIRECTS`        | 5          | Maximum redirects per feed request.                                                        |
| `OPENCONDITIONS_DOWNLOAD_MAX_BYTES`   | 8589934592 | 8 GiB for streamed downloads such as a road extract.                                       |
| `OPENCONDITIONS_DOWNLOAD_TIMEOUT_MS`  | 1800000    | 30 minutes per download.                                                                   |

For the Italian charging register, configure [the shared request budget and timeout](pun-qualification.md). For Japan's weather feeds, check [the shared egress ID and coverage limits](jma-ingestion.md).

## Storage and retention

To keep less of a feed, to see what your selection writes or to stop ingest before a disk is full, [plan storage and load](capacity.md).

| Setting                                    | Default      | Effect                                                                                                                                                                                                                                     |
| ------------------------------------------ | ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `OPENCONDITIONS_HISTORY_DAYS`              | 7            | Purge older tombstones and prune older revisions, keeping a record's latest revision.                                                                                                                                                      |
| `OPENCONDITIONS_EVENT_CLASSES`             | `situation`  | Record classes with [ordered events](storage.md#publications-and-events), separated by commas. Accepts `situation`, `feature` and `offer`, or `none`. Add a source ID, as in `feature:de-parking`, to keep the events of that source only. |
| `OPENCONDITIONS_ROLLUP_HOURLY_DAYS`        | 35           | Retain hourly summaries.                                                                                                                                                                                                                   |
| `OPENCONDITIONS_ROLLUP_DAILY_DAYS`         | 400          | Retain daily summaries.                                                                                                                                                                                                                    |
| `OPENCONDITIONS_RAW_DIR`                   | `./data/raw` | Private cache for [raw payloads](ingest.md#raw-payloads) and [files needed after a restart](ingest.md#startup-catch-up). Compose and OpenMapX set `/data/raw` on each process's own volume.                                                |
| `OPENCONDITIONS_RAW_MAX_BYTES`             | 10737418240  | 10 GiB eviction target per directory. `0` disables the byte cap. Protected payloads can exceed it.                                                                                                                                         |
| `OPENCONDITIONS_RAW_HOT_HOURS`             | 48           | Keep distinct recent payloads, subject to tier and space pressure.                                                                                                                                                                         |
| `OPENCONDITIONS_RAW_THIN_DAYS_SITUATION`   | 14           | Thin older situation payloads to one per hour, up to this age.                                                                                                                                                                             |
| `OPENCONDITIONS_RAW_THIN_DAYS_OBSERVATION` | 7            | Same age limit for observation payloads.                                                                                                                                                                                                   |
| `OPENCONDITIONS_RAW_ZSTD_LEVEL`            | 9            | Compression level, 1 to 22.                                                                                                                                                                                                                |

[Observation history](storage.md) varies by property. Raw feed payloads, database history and the [nightly GeoParquet export](archive.md#nightly-build) have separate retention policies.

## Memory

Compose and OpenMapX allow `8g` for primary ingest and `6g` for the heavy process. The image sets the main Node.js old-space limit to 50% of container memory. The importers, the child processes that read what feeds answer, can together use another 35%. The importer of DATEX II traffic measurements is a native Linux executable that takes the same share as its hard limit. Where it cannot run, those feeds report why in `/feeds/status` and publish nothing. All importers need [Linux 5.9 or later](compose.md#if-no-importer-runs) with seccomp. The other ones also need Node.js 25 or later, which the image has, because older versions cannot deny a process the network. Allow room for buffers, decompression, database writes and graph rebuilds. The national charging registers can consume several gigabytes together. What one importer may answer is a share of the main process's heap, so that none can exhaust it. A larger answer fails that poll with the reason in `lastError`. France's register, the largest, needs a container of 5 GB or more. Check memory during full imports before lowering a limit.

The heaps of all importers running at once, short trials included, stay within that share. With less memory fewer of them run side by side, and below 960 MB large feeds and streamed ones take turns. Ingest needs 704 MB for importers, which is the share of a container with about 2 GB. With less it does not start, and the log names the setting to change. An [`instance` command](feeds.md#approve-feeds) that tries importers runs beside the service and starts one at a time.

| Setting                                    | Default                 | When to change it                                                                                                                                                |
| ------------------------------------------ | ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `OPENCONDITIONS_IMPORTER_MEMORY_MB`        | 35% of available memory | Set the heap in MB that all importers share, 704 or more. Raise it when a large feed fails with `heap out of memory`. `NODE_OPTIONS` do not apply to them.       |
| `OPENCONDITIONS_LATEST_CACHE_MB`           | 8% of the heap limit    | Bound the memory used to avoid rereading unchanged series. A source must fit as a whole. `0` disables this cache.                                                |
| `OPENCONDITIONS_DB_WRITE_BATCH_SIZE`       | 1000                    | Use 1 to 1000 rows per bulk statement. Lower values can reduce PostgreSQL memory use and lengthen writes. A poll still commits as one transaction.               |
| `OPENCONDITIONS_MAX_OBSERVATIONS_PER_POLL` | 1000000                 | Reject polls above this reading count. Other record classes have a separate 100,000-row limit per source and class.                                              |
| `OPENCONDITIONS_SHRINK_TRIPWIRE_RATIO`     | 0                       | Hold a sudden drop to zero in an event snapshot until repeated polls confirm it. `0.1` also holds a drop to 10% or less. Formats such as CSV use at least `0.5`. |

## Roads and crowd reports

Configure [graph coverage and binding](routing.md#import-a-road-graph) with `SEGMENT_REGIONS`, `SEGMENT_HIGHWAY_CLASSES` and `BIND_*`. An empty region list imports no roads. Set `OPENLR_RESOLVER_URL` only with a working resolver. Nightly Overpass lookups for sensors without a speed baseline are [off by default](#polling-and-feed-selection).

Set `TRAVEL_TIME_ROUTING=true` to [try published travel times for routing](speed-coverage.md#try-travel-times-for-routing). It is off by default, and any other value leaves it off.

The primary rebuilds road segments on `SEGMENT_REBUILD_CRON` (Monday at 04:00 UTC, `0 4 * * 1`). By default it derives weekly speed profiles after the rebuild activates the new graph. A failed activation skips that derivation. If you disable scheduled rebuilds, profiles run independently on Monday at 03:30 UTC.

Set `SEGMENT_PROFILE_CRON` to a separate UTC cron expression to run profiles independently. Set either variable to `off` to disable that job.

For [crowd reports](contributions.md), keep `OPENCONDITIONS_CROWD_LICENSE` and `OPENCONDITIONS_CROWD_SOURCE_URI` consistent across ingest and contributions. The defaults are `ODbL-1.0` and no credit URL.
