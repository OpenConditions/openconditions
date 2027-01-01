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

For database URLs, keys and tokens, a nonempty variable takes precedence over the file named by `<NAME>_FILE`. Use one method per secret. A configured but empty or unreadable database URL, secrets key or operator token file can prevent startup.

### Configuration under OpenMapX

Open **Admin → System → Services** and choose `openconditions-ingest` or `openconditions-ingest-heavy`. **Configuration** lists settings and their host variables. **Credentials** lists secret names. OpenMapX supplies the database login. Manage the permanent ID, approved feeds (`ingestFeeds`), feeds for the heavy process (`ingestWorkerFeeds`), crowd credits and generated keys in the [extension settings](openmapx.md).

In the instance directory, run `chmod 600 infra/docker/.env` before editing the file. Enter each setting on its own line. Never interpolate a credential into another variable. For example, to increase the primary's rate limit, add `SERVICE_OPENCONDITIONS_INGEST_RATE_LIMIT_MAX=300` and run `openmapx services start openconditions-ingest`.

After adding, rotating or removing a service credential, run `openmapx services update openconditions-ingest`. This pulls the image and recreates the container, briefly interrupting requests. Substitute the heavy service ID if it uses the credential. Check **Logs** and the feed's next poll.

## Database and identity

| Variable                     | What to set                                                                                                                                                                                                           |
| ---------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `DATABASE_URL`               | A direct PostgreSQL connection as `openconditions_ingest`. In Compose, `OPENCONDITIONS_INGEST_DATABASE_URL` supplies this secret. See [database preparation](database-migrations.md#preparing-a-standalone-database). |
| `OPENCONDITIONS_INSTANCE_ID` | A stable lower-case DNS name.                                                                                                                                                                                         |
| `OPENCONDITIONS_SECRETS_KEY` | The same 64 hexadecimal characters on all services of this instance. [Store a recovery copy](identity.md) before first start.                                                                                         |

For a standalone server, size the [database pools](database-migrations.md#connection-budget) for every ingest process and any overlap during an update.

## Polling and feed selection

| Variable                               | Default and effect                                                                                                                                                                                         |
| -------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `OPENCONDITIONS_INGEST_ROLE`           | `primary` runs the API, polling and maintenance. `heavy` polls the feeds given to a worker and serves a health check.                                                                                      |
| `OPENCONDITIONS_INGEST_FEEDS`          | Empty. No publisher is contacted for feed data. Accepts comma-separated `feed-id@review` entries [from `feed-review`](feeds.md#approve-feeds). Patterns are refused. Set the same value on both processes. |
| `OPENCONDITIONS_INGEST_WORKER_FEEDS`   | Empty. IDs of approved feeds the [second process](ingest.md#a-second-ingest-process) polls instead of the primary. Set the same value on both. On-demand feeds stay with the primary.                      |
| `OPENCONDITIONS_OSM_MAXSPEED_FALLBACK` | Off. `true` lets the primary ask Overpass each night for speed limits near approved sensors without a speed baseline. This sends their locations.                                                          |
| `OPENCONDITIONS_INGEST_HANDOVER_MS`    | `0`. Positive values skip migrations and grants. Use only for [compatible rolling deployments](ingest.md#rolling-deployments).                                                                             |

An entry that is not a feed ID with a review code stops startup, and so do contradictory lists. An ID missing from the catalogue is logged as an error and shown to the operator under `selection.unavailable` in `/feeds/status`. The other feeds carry on.

The selection does not cover a [remote catalogue](#catalogue-overrides) or the [road graph import](routing.md#import-a-road-graph). Each has its own setting and is off by default. To restrict outgoing requests further, enforce a network policy on the host.

### Catalogue overrides

Ingest loads the catalogue at startup. For a given feed ID, a mounted definition takes precedence over a remote definition, which takes precedence over the bundled one. Review URLs, rights and credentials before adding either layer. Use the same catalogue on both processes. A definition that changes an approved feed's terms or requests needs [another review](feeds.md#when-a-feed-needs-another-review).

- Set `OPENCONDITIONS_FEEDS_DIR` to a readable directory laid out like [feeds/](https://github.com/OpenConditions/openconditions/tree/main/feeds), with `<domain>/<region>.jsonc` files and optional `credentials.jsonc`. Verify the mount. A missing directory contributes no overrides. OpenMapX does not expose this setting.
- To fetch a bundle on startup, set `OPENCONDITIONS_FEEDS_REMOTE_ENABLED=true` and `OPENCONDITIONS_FEEDS_REMOTE_URL` to a public HTTPS URL serving the [atlas format](https://github.com/OpenConditions/openconditions/tree/main/atlas). Keep secrets out of the URL and bundle. Ingest validates the merged catalogue and rejects remote definitions that could redirect shared credentials to a new host. Neither layer can approve a feed or use a method its publisher forbids, such as [searching Canadian Datamart listings](provider-coverage.md#canadian-alerts-and-weather).
- Persist `OPENCONDITIONS_STATE_DIR`. The remote layer caches its last accepted bundle in `feeds/remote-snapshot.json` under that directory (default `/data`). On failure it tries the saved copy, then skips the remote layer if necessary. Check the startup log and `/feeds/status` after a restart. A selected feed that only the remote layer defines stays off while that layer is missing.

### Credentials

Look up [feed credentials](feed-credentials.md) by feed ID. Follow the [setup steps](feeds.md#credentials) for keys and accounts or [log in with OAuth](ingest.md#oauth2-logins). A missing required variable leaves that feed unscheduled.

For OpenStreetMap feeds, road imports and speed lookups, set `OVERPASS_URLS` to a comma-separated list of base or interpreter URLs in fallback order. Standalone ingest falls back to `OVERPASS_URL`, then to the catalogue defaults `https://overpass-api.de` and `https://overpass.kumi.systems`. A connection failure, timeout, HTTP 429 or 5xx can send the same query to the next server. Check that each may receive the requested area or sensor location.

OpenMapX supplies the list when it manages the OSM engines. Public servers are included only when **Allow public Overpass API** is on. Reapply both ingest services after changing the selection. With no permitted destination, the query fails locally. Granted local interpreters accept direct POSTs without a private-host exception. Redirects from those requests are refused.

## HTTP access

| Setting                                  | Default           | Effect                                                                                                                 |
| ---------------------------------------- | ----------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `HOST`, `PORT`                           | `0.0.0.0`, `4100` | Listen on all IPv4 interfaces. Use `127.0.0.1` for a local process. Compose binds the published host port to loopback. |
| `RATE_LIMIT_MAX`, `RATE_LIMIT_WINDOW_MS` | `120`, `60000`    | Public request budget per client. The bucket refills continuously. HTTP 429 includes `Retry-After`.                    |
| `STREAM_MAX_CONNECTIONS`                 | `100`             | Concurrent public situation streams. Additional attempts receive HTTP 503.                                             |
| `OPENCONDITIONS_ON_DEMAND_DEADLINE_MS`   | `3000`            | How long a read waits for upstreams. An unfinished fetch can populate a later read.                                    |
| `OPENCONDITIONS_OPERATOR_TOKEN`          | Unset             | Optional bearer token of at least 32 characters. Allows restricted data on routes that support operator reads.         |

Keep the operator token out of public clients. A valid token bypasses rate limits. With a token configured, a different bearer normally receives HTTP 401 and uses the public budget. With no token configured, even bearer requests read public data. Check `scope` in `GET /sources`. [Public exports](api.md) still enforce public restrictions. Keep `Vary: Authorization` and `Cache-Control: private, no-store` intact on operator responses.

The limiter skips `/status` and loopback connections. Set [`TRUST_PROXY_CIDRS` and `TRUST_PROXY_CHAIN_CIDRS`](reverse-proxies.md) before sharing the API. For a separate, private metrics listener, see [Prometheus](monitoring.md).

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

| Setting                                    | Default      | Effect                                                                                                                                                |
| ------------------------------------------ | ------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `OPENCONDITIONS_HISTORY_DAYS`              | 7            | Purge older tombstones and prune older revisions, keeping a record's latest revision.                                                                 |
| `OPENCONDITIONS_EVENT_CLASSES`             | `situation`  | Record classes with [ordered events](storage.md#publications-and-events), separated by commas. Accepts `situation`, `feature` and `offer`, or `none`. |
| `OPENCONDITIONS_ROLLUP_HOURLY_DAYS`        | 35           | Retain hourly summaries.                                                                                                                              |
| `OPENCONDITIONS_ROLLUP_DAILY_DAYS`         | 400          | Retain daily summaries.                                                                                                                               |
| `OPENCONDITIONS_RAW_DIR`                   | `./data/raw` | Private cache for [raw payloads](ingest.md#raw-payloads). Compose and OpenMapX set `/data/raw` on each process's own volume.                          |
| `OPENCONDITIONS_RAW_MAX_BYTES`             | 10737418240  | 10 GiB eviction target per directory. `0` disables the byte cap. Protected payloads can exceed it.                                                    |
| `OPENCONDITIONS_RAW_HOT_HOURS`             | 48           | Keep distinct recent payloads, subject to tier and space pressure.                                                                                    |
| `OPENCONDITIONS_RAW_THIN_DAYS_SITUATION`   | 14           | Thin older situation payloads to one per hour, up to this age.                                                                                        |
| `OPENCONDITIONS_RAW_THIN_DAYS_OBSERVATION` | 7            | Same age limit for observation payloads.                                                                                                              |
| `OPENCONDITIONS_RAW_ZSTD_LEVEL`            | 9            | Compression level, 1 to 22.                                                                                                                           |

[Observation history](storage.md) varies by property. Raw feed payloads, database history and the [nightly GeoParquet export](archive.md#nightly-build) have separate retention policies.

## Memory

Compose and OpenMapX allow `8g` for primary ingest and `6g` for the heavy process. The image sets the main Node.js old-space limit to 50% of container memory. The importers, the child processes that read what feeds answer, can together use another 35%. The importer of DATEX II traffic measurements is a native Linux executable that takes the same share as its hard limit. It needs kernel 5.9 or later with seccomp. Where it cannot run, those feeds report why in `/feeds/status` and publish nothing. The other importers need Node.js 25 or later, which the image has, because older versions cannot deny a process the network. Allow room for buffers, decompression, database writes and graph rebuilds. The national charging registers can consume several gigabytes together. Check memory during full imports before lowering a limit.

| Setting                                    | Default                 | When to change it                                                                                                                                                |
| ------------------------------------------ | ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `OPENCONDITIONS_IMPORTER_MEMORY_MB`        | 35% of available memory | Set the heap in MB that all importers share. Raise it when a large feed fails with `heap out of memory`. The parent's `NODE_OPTIONS` do not apply to them.       |
| `OPENCONDITIONS_LATEST_CACHE_MB`           | 8% of the heap limit    | Bound the memory used to avoid rereading unchanged series. A source must fit as a whole. `0` disables this cache.                                                |
| `OPENCONDITIONS_DB_WRITE_BATCH_SIZE`       | 1000                    | Use 1 to 1000 rows per bulk statement. Lower values can reduce PostgreSQL memory use and lengthen writes. A poll still commits as one transaction.               |
| `OPENCONDITIONS_MAX_OBSERVATIONS_PER_POLL` | 1000000                 | Reject polls above this reading count. Other record classes have a separate 100,000-row limit per source and class.                                              |
| `OPENCONDITIONS_SHRINK_TRIPWIRE_RATIO`     | 0                       | Hold a sudden drop to zero in an event snapshot until repeated complete polls confirm it. Set `0.1` to flag a count at or below 10% of the previous publication. |

## Roads and crowd reports

Configure [graph coverage and binding](routing.md#import-a-road-graph) with `SEGMENT_REGIONS`, `SEGMENT_HIGHWAY_CLASSES` and `BIND_*`. An empty region list imports no roads. Set `OPENLR_RESOLVER_URL` only with a working resolver. Nightly Overpass lookups for sensors without a speed baseline are [off by default](#polling-and-feed-selection).

Set `TRAVEL_TIME_ROUTING=true` to [try published travel times for routing](speed-coverage.md#try-travel-times-for-routing). It is off by default, and any other value leaves it off.

The primary rebuilds road segments on `SEGMENT_REBUILD_CRON` (Monday at 04:00 UTC, `0 4 * * 1`). By default it derives weekly speed profiles after the rebuild activates the new graph. A failed activation skips that derivation. If you disable scheduled rebuilds, profiles run independently on Monday at 03:30 UTC.

Set `SEGMENT_PROFILE_CRON` to a separate UTC cron expression to run profiles independently. Set either variable to `off` to disable that job.

For [crowd reports](contributions.md), keep `OPENCONDITIONS_CROWD_LICENSE` and `OPENCONDITIONS_CROWD_SOURCE_URI` consistent across ingest and contributions. The defaults are `ODbL-1.0` and no credit URL.
