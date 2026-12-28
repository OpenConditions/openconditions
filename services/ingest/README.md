# OpenConditions Ingest

Fetches open road-condition, fuel, parking, charging, camera, hazard, weather, vehicle and border feeds, parses road
events into model situations, flow feeds into measurement sites (features) and
their `traffic.*` readings (observations), fuel feeds into stations and their
prices, parking feeds into parking sites, their `parking.*` occupancy readings
and their rates (offers), and charging feeds into charging sites with their
EVSEs and connectors, their `charging.*` status readings and their energy
tariffs (offers), camera feeds into cameras with their views and each
view's `camera.image` reading, and hazard feeds into CAP alerts and natural
hazards (situations) and satellite fire pixels (transient `fire.frp`
readings), weather feeds into weather stations with a channel per
road-surface sensor and their `weather.*` and `road.*` readings, maintenance
tracking into anonymous `vehicle.position` readings, and border feeds into
crossings with a lane group per queue and its `border.wait` reading, and
writes them to the shared PostGIS `conditions` schema. Also serves the public,
rate-limited record API and the routing outputs (`/segments/conditions.json`,
Valhalla exclusions), both described at `GET /openapi.json`. Paths never break:
a breaking change gets a new path, and the old one keeps its contract (see
[the public API](../../README.md#public-api)):

- situations: `/situations` (JSON, `.geojson`, `.jsonld`), `/situations/{id}`,
  `/traff.xml`, `/cifs.xml`, `/cifs.json`, `/datex2/situations.xml`, and the `/stream` of server-sent events;
- features: `/features` (JSON, `.geojson`, `.jsonld`; `canonical=1` for the
  canonical view, `expand=components` for components) and `/features/{id}`;
- offers: `/offers` and `/offers/{id}`;
- observations: `/observations/latest` (the reading in effect of every series;
  `canonical=1` for fused readings), `/observations/grid` (one property's readings
  since an instant, aggregated per cell; both take `minConfidence` to leave out
  readings of lower stated confidence, such as low-confidence fire detections) and
  `/observations` (one series' raw readings, or its hourly or daily rollups beyond
  the raw retention);
- `/history/{class}/{id}`, `/taxonomy`, `/schemas/{path}`, `/coverage`.

Every record leaves through the request's scope. The **public scope**, the
default, withholds every record of a restricted source (a feed whose rights are
share-alike, or whose redistribution is not established: denied, unstated, or
granted by a licence claim no one has checked against the publisher's
statement; see `feeds/README.md`) and every record whose licence is not
public. The **operator scope** withholds nothing; a request reads in it with
`Authorization: Bearer <OPENCONDITIONS_OPERATOR_TOKEN>` and skips the rate
limiter. Any other bearer value is answered
`401 {"error":"invalid operator token"}`, and counts against the caller's rate
limit. While no token is set there is no operator scope: every request, a
bearer one included, reads in the public scope, and the service logs
`operator scope disabled: restricted sources are not served` at startup. Every response varies on `Authorization`; an operator
response is `Cache-Control: private, no-store`. The speed surface
(`/segments.geojson`, `/segments/speed.csv`) withholds, in the public scope, a
speed any restricted source contributed to. The emitters
(`/situations.geojson`, `/situations.jsonld`, `/traff.xml`, `/cifs.xml`, `/cifs.json`,
`/datex2/situations.xml`, `/stream`, `/features.geojson`, `/features.jsonld`)
are public feeds and always read in the public scope. A crowd reporter's key is
stripped in every scope. What each route reads is in
[`docs/storage.md`](../../docs/storage.md#read-api).

Feeds with `accessMode: "on_demand"` are not polled. A `/features`,
`/observations/latest` or `/offers` read with a `bbox` and a kind, property or
domain such a feed produces (of the class the route lists: a feed producing
no offers is never fetched for `/offers`) first fetches the feed's stale grid cells inside its
coverage, within its request limits, writes the answers with an expiry and then
answers from storage. The JSON response carries a `coverage` block saying which
on-demand sources were complete for the area (`partial: true` when one was not,
with the reason: too many cells, rate-limited, failed, past the deadline, or
missing credentials). A read without a `bbox` or for a past `at`, and the
GeoJSON and JSON-LD variants, never fetch; `source` limits the sources fetched.
A reader claims a cell in the ledger before fetching it, so readers in other
processes do not fetch it too; a claim a crashed reader left lapses after its
requests' timeout.

| Env var                                | Meaning                                                                                                                      | Default             |
| -------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- | ------------------- |
| `OPENCONDITIONS_OPERATOR_TOKEN`        | Bearer token granting the operator scope; at least 32 characters, or the service fails boot.                                 | unset (public only) |
| `OPENCONDITIONS_ON_DEMAND_DEADLINE_MS` | How long a read waits for its on-demand fetches before it answers from storage; a later fetch still lands for the next read. | 3000                |

## Configuration under OpenMapX

OpenMapX starts this service by default on hosts with `--skip-service`. For a [remote-only installation](../../README.md#using-openconditions-with-openmapx), skip both ingest and the contributions API. The settings below apply to local ingest.

OpenMapX runs this service as a community service. It passes the
`container.environment` of `service.json` to the container verbatim, so that
block holds literal values only (`PORT`, `HOST`, `OPENCONDITIONS_INGEST_ROLE`, and `OPENCONDITIONS_RAW_DIR`,
`OPENCONDITIONS_ARCHIVE_DIR` and `OPENCONDITIONS_STATE_DIR`, which put what the
service writes on its volume). Everything an operator sets is a field of the
service's `configSchema`. A guard test (`scripts/__tests__/service-manifests.test.ts`)
holds to one or the other every variable named in the source of the service
and of the workspace packages it depends on: read as `env["X"]` or
`process.env.X`, handed to a reader with the environment (`envInt(env, "X")`),
or written as an `OPENCONDITIONS_*` or `*_CRON` name. A name built at run time
escapes it.

- **Database connection**: `service.json` declares `requests.database.roles` for the `openconditions_ingest` role (`create-schema:conditions`). OpenMapX provisions the role, configures its search path (`conditions, extensions`), and mounts `/run/secrets/DATABASE_URL` (`DATABASE_URL_FILE`) automatically before the service starts; `DATABASE_URL` is not a `configSchema` setting. A `DATABASE_URL_FILE` that is set but unreadable or empty stops the service at boot, naming the file and the cause. The role's connections are shared with the heavy-feeds process, so each process's pools have fixed maxima that fit the role's limit together; see [the connection budget](../../docs/database-migrations.md#connection-budget).
- **Pool sizes (standalone only)**: a deployment whose ingest role has no such limit may raise the maxima with `OPENCONDITIONS_DB_WRITER_MAX` (the pipeline's pool; default 4 on the primary, 3 on a feeds process), `OPENCONDITIONS_DB_API_MAX` (the HTTP API's pool, primary only; default 3) and `OPENCONDITIONS_DB_MAINTENANCE_MAX` (default 2 on the primary, 1 on a feeds process), each a positive integer; anything else stops the service at boot. Releases up to 0.8.2 used 5 for both the writer and the API pool. They are not `configSchema` settings: under OpenMapX an operator cannot set them.
- **Secrets** (`x-openmapx-secret`): `OPENCONDITIONS_SECRETS_KEY`, `OPENCONDITIONS_OPERATOR_TOKEN` and the feed credentials. OpenMapX mounts each as a file and sets `<KEY>_FILE` to its path; the service reads `<KEY>`, else the file `<KEY>_FILE` names. A secret has no default. An `OPENCONDITIONS_OPERATOR_TOKEN_FILE` that is set but unreadable or empty stops the service at boot, naming the file and the cause.
  - `OPENCONDITIONS_SECRETS_KEY` is required: the OAuth2 grants' tokens are encrypted with it in the OpenConditions tables (64 hexadecimal characters). Under OpenMapX the extension (`extension.json`) generates it once and shares the same value across all four OpenConditions services. After migrating, the service seals a check value with it in `conditions.secrets_key_check`, which the other services verify their copy against. The service refuses to start without it, with a malformed one, or with one that cannot decrypt a stored grant or the check value. It is not recoverable from the OpenConditions tables, and OpenMapX's vault keeps it encrypted with OpenMapX's own secrets key: keep both keys in your recovery set; see [secrets encrypted at rest](../../README.md#secrets-encrypted-at-rest).
  - `OPENCONDITIONS_OPERATOR_TOKEN` is generated by the extension (`extension.json`) and shared with the `openconditions` integration and `data-manager`'s `road-conditions-feed` capability, so OpenMapX reads local data in the operator scope without manual token copying. The integration never sends this token to a remote endpoint. Without it, callers read in the public scope and receive no Tankerkönig (DE), E-Control (AT) or OpenStreetMap fuel station, no OpenStreetMap, BNLS (FR) or Mobidrom Park+Ride (DE) car park, no OpenStreetMap, Open Charge Map or NAP Slovenija charge point, and no Windy, OpenStreetMap or US 511 state camera; their reads also count against `RATE_LIMIT_MAX` like any public client's.
- **Instance id**: `OPENCONDITIONS_INSTANCE_ID`, required, a lower-case DNS name set once before the first start (through the extension's `instanceId` setting) and never changed. The extension delivers the same value to every OpenConditions service, and the first ingest process seals it in the database; see [the instance id](../../README.md#the-instance-id).
- **Settings**: every other knob (the crowd credit `/sources` states, `OPENCONDITIONS_CROWD_LICENSE` and `OPENCONDITIONS_CROWD_SOURCE_URI`, which the extension shares with the contributions API, `OPENCONDITIONS_INGEST_FEEDS` via `ingestFeeds`, the rate limits, `TRUST_PROXY_CIDRS` and `TRUST_PROXY_CHAIN_CIDRS` ([reverse proxies](../../docs/reverse-proxies.md)), `SEGMENT_*`, `BIND_*`, `OPENLR_RESOLVER_URL`, the egress and download caps, the raw archive, rollup and archive retention, the job schedules, `OVERPASS_URLS` on hosts without a managed [OSM query engine](#credentials), the remote feed bundle). Each carries its default in the manifest; an empty default leaves the service's built-in default.

Under **Admin → System → Services**, open `openconditions-ingest` and choose **Configuration** to find the variable for each service setting. Set it in the host’s `infra/docker/.env`, for example `SERVICE_OPENCONDITIONS_INGEST_RATE_LIMIT_MAX=300`. Run `openmapx services start openconditions-ingest` to apply ordinary settings.

For feed credentials, look up each variable under **Credentials**. Run `chmod 600 infra/docker/.env` before adding credentials. Write each as a plain `NAME=value` line and never reference it from another variable. After adding, rotating or removing a credential, run `openmapx services update openconditions-ingest`. This pulls the image and recreates the container. Keep a protected copy of recovery keys. Manage extension-owned credentials in the extension’s settings.

The field list is written by `pnpm gen:credentials` from `SERVICE_FIELDS` in `scripts/lib/gen-credentials-lib.ts` and the feed catalogue. Outside OpenMapX the same variables are plain environment variables. See `.env.example`.

### Memory

`service.json` limits the container to `8g`. The value is literal, because
OpenMapX never expands variables in a community manifest; to change it, change
`service.json`. The image caps the V8 heap at 55% of that limit
(`NODE_OPTIONS=--max-old-space-size-percentage=55`; Node reads the cgroup
limit), so raising or lowering the limit moves the heap with it: 4505 MB of
heap under `8g`, 3379 MB under `6g`. The parse child below takes up to 30%,
and the remaining 15% is for what lives outside the heaps (fetch buffers,
decompression, the raw archive's compression), so both heaps full at once
still fit the limit. An operator who sets `NODE_OPTIONS` or
`OPENCONDITIONS_PARSE_HEAP_MB` replaces these defaults and sizes the three
together. A segment region (`SEGMENT_REGIONS`) adds its weekly rebuild to the
service's heap: about 1.7 GB for Germany.

The national charging registers are the largest polls: IRVE (a 133 MB CSV, and 19 MB of tariffs),
BNetzA (55 MB), NDW's and OCPDB's OCPI dumps. Their drafts stay on the heap
from parse until the write commits, so the scheduler parses and writes one
poll whose payloads reach 16 MiB at a time; smaller polls never wait for it.
Such a payload is parsed in a child process, which sends the drafts back in
slices: its seconds of synchronous parsing no longer stall the other polls
or the API, and a parse that outgrows the child's heap fails that poll
alone. The child's heap is capped at 30% of the container's memory
(`--max-old-space-size-percentage=30`; NDW's register, 288 MB of JSON, needs less than 800 MB),
or at `OPENCONDITIONS_PARSE_HEAP_MB`; it inherits none of the service's
`NODE_OPTIONS`. It stops a minute after its last parse, so the heap a register
took is not held between polls. A parse that reads reference data (a site
table) stays inline.
Between polls a feed keeps only its latest payloads (gzipped in memory above
1 MiB) and, for a charging feed with a live status role, the status index of
its last full parse: a poll that fetches only live states writes their
readings through that index without parsing the snapshot again. A live state
is written only when it changes (its validity follows the feed's polling,
computed when read), so such a poll writes the one to few thousand states that
changed (IRVE, OCPDB), not every charge point.
With these four feeds alone the heap holds up to about 2.7 GB of live data
and the container peaked at 4.2 GB under a `4g` limit. `6g` is the floor for
them, though NDW's parse alone now fits the child's 30% of `3584m`: the four
have not been measured together again in a smaller container. The default `8g`
leaves room for the rest of the catalogue and a segment region.

### Database connections

The service keeps three connection pools, each with its own timeouts, set as
connection startup parameters rather than on the database or role (which
OpenMapX shares):

| Pool (`application_name`)           | Serves                                                                                                           | Statement | Lock wait | Idle in transaction |
| ----------------------------------- | ---------------------------------------------------------------------------------------------------------------- | --------- | --------- | ------------------- |
| `openconditions-ingest-writer`      | Feed polls, the binding drain, the segment-speed and fusion refreshes                                            | 5 min     | 1 min     | 10 min              |
| `openconditions-ingest-api`         | HTTP reads and on-demand cell writes                                                                             | 20 s      | 5 s       | 1 min               |
| `openconditions-ingest-maintenance` | Partitions, rollups, the sweep, raw eviction, poll-history pruning, baselines, the archive and the segment spine | 1 h       | 5 s       | 15 min              |

By default the primary uses up to 4 writer connections, 3 API connections and 2 maintenance connections. Idle connections close after 30 seconds. A [feeds process](#a-second-ingest-process) uses up to 3 writer connections and 1 maintenance connection for raw eviction. Both roles keep one additional connection, `openconditions-ingest-claims`, open for the life of the process. Migrations open their own connection while they run.

A poll that runs or waits past them fails with an error starting
`db_timeout:`, keeps the last publication and is tried again on its next tick.
A maintenance job that meets a held lock leaves the work to its next run: the
sweep skips the busy source (`busy` in its log line), and the hourly partition
run tries again an hour later, as partitions exist 16 days ahead. At boot the
partitions are tried a few times before the service gives up. Migrations run
without a statement or lock timeout.

### Metrics

`OPENCONDITIONS_METRICS_PORT` (default unset, metrics off) serves Prometheus metrics of the feeds this process polls at `GET /metrics`, on a port of its own. It listens on `OPENCONDITIONS_METRICS_HOST` (default `127.0.0.1`, whatever `HOST` is); any address but a loopback one needs `OPENCONDITIONS_METRICS_TOKEN`, a bearer token of at least 32 characters that reads the metrics alone. See [monitoring](../../docs/monitoring.md) for the metrics, a scrape configuration and alerting rules.

### Startup catch-up

On boot, each ingest process reads `conditions.source_status` once for the feeds
it schedules. Any feed with no recorded poll attempt, or whose last durable
network success and last attempt are both at least one cadence old, runs one
startup catch-up before its regular cron schedule continues. Feeds that were
attempted (succeeded or failed) within their cadence are left to their regular
cron slot, which bounds upstream traffic across restarts.

Catch-ups are grouped by the host each feed polls (feeds without a resolvable
host form their own group) and ordered by each feed's deterministic seconds
offset (`0–59 s`). The first feed in each host group starts after a delay of its
seconds offset, and subsequent feeds on the same host are spaced so the host's
catch-up start rate does not exceed its steady-state poll rate (the sum of
`1 / cadenceSec` across that host's scheduled feeds). Any feed whose spaced
delay would reach its own cadence, or whose regular cron slot arrives first,
skips the extra catch-up.

## A second ingest process

All feeds share one Node process, and a feed's parse and its records'
validation run on its main thread. A large feed (NDW's `nl-ndw-flow`, about
174 000 readings a poll) delays every other feed's poll behind it, and one that
takes longer than its cadence skips its own ticks. Such feeds can run in a second
process of the same image, with its own thread, heap and parse child:

| Env var                               | Meaning                                                                                                 | Default            |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------- | ------------------ |
| `OPENCONDITIONS_INGEST_ROLE`          | `primary`, or `feeds` for a process that only polls the feeds `OPENCONDITIONS_INGEST_FEEDS` names.      | `primary`          |
| `OPENCONDITIONS_INGEST_FEEDS`         | Comma-separated feed ids this process polls; `*` matches any run of characters (`nl-ndw-*`).            | unset (every feed) |
| `OPENCONDITIONS_INGEST_FEEDS_EXCLUDE` | Comma-separated feed ids (or patterns) this process leaves to another process. Applied after the above. | unset (none)       |

The **primary** serves the HTTP API, including on-demand reads. It runs the catalogue sync, partitions, rollups, record sweep, fusion and federation refreshes, binding queue drain, segment, baseline and archive jobs, poll-history pruning and boot rebind. A **feeds** process polls its assigned feeds and serves only `GET /status`. By default both roles run migrations under the same advisory lock. Each process closes abandoned poll attempts for the work it claims and archives raw payloads under its own `OPENCONDITIONS_RAW_DIR`.

Each evicts the blobs in its own directory, whichever feed they are of, by the
same rules as one archive (a source's payloads are weighed together wherever
they lie); the raw cap (`OPENCONDITIONS_RAW_MAX_BYTES`) applies to each
directory separately. A feed moved from one process to the other has the
payloads it already archived evicted on their normal schedule by the process
that holds them. A feeds process's polls leave their road-graph binding work
queued for the primary's next drain.

To split the work, set `OPENCONDITIONS_INGEST_FEEDS_EXCLUDE` on the primary and `OPENCONDITIONS_INGEST_FEEDS` on the feeds process to the same list. Each polled feed then belongs to one process. A name in the inclusion list that matches no feed stops startup, as does a feeds process left with nothing to poll. An unmatched exclusion only warns, so the primary keeps serving if a release drops an excluded feed.

Each active process holds PostgreSQL session advisory locks for its polled feeds and the primary also holds the primary lock. By default a conflicting process exits before migrations or HTTP startup. See [Rolling deployments](#rolling-deployments) if your platform starts a replacement before it stops the current process.

The feeds process needs the settings its polls read, set to the primary's
values: in a standalone deployment `DATABASE_URL`, and in every deployment
`OPENCONDITIONS_INSTANCE_ID` (its records' namespace), the credentials of its
feeds, `OPENLR_RESOLVER_URL`, the egress, fetch and raw archive settings.
Under OpenMapX the platform fills `DATABASE_URL` for both processes from their
database role. `GET /feeds/status` on the primary lists every feed with its
durable status, whichever process polls it. `raw replay` reads the blobs in
its process's directory, and `raw gc` evicts those, so run them in the process
that archived the payloads.

Under OpenMapX the second process is the optional service `openconditions-ingest-heavy` (`services/ingest-heavy/service.json`), registered in `extension.json` with `"optional": true` so it is reviewed at install time but not started until enabled. It runs the same image with `OPENCONDITIONS_INGEST_ROLE=feeds`, its own volume, a memory limit of `6g` (the floor for NDW's charging register), and the ingest service's fields. Its manifest declares the same `postgis`, `overpass` and `openconditions_ingest` database-role grants as `openconditions-ingest`, and `extension.json` projects the shared settings (`OPENCONDITIONS_INSTANCE_ID`, `OPENCONDITIONS_SECRETS_KEY`, `OPENCONDITIONS_OPERATOR_TOKEN`, `OPENCONDITIONS_CROWD_LICENSE`, `OPENCONDITIONS_CROWD_SOURCE_URI`) onto it automatically when enabled. To split heavy feeds such as `nl-ndw-flow,nl-ndw-charging` into it:

1. On `openconditions-ingest-heavy`, set `OPENCONDITIONS_INGEST_FEEDS` to the list (`SERVICE_OPENCONDITIONS_INGEST_HEAVY_OPENCONDITIONS_INGEST_FEEDS` in OpenMapX's `.env`) and set any feed credentials those feeds need.
2. On `openconditions-ingest`, set `OPENCONDITIONS_INGEST_FEEDS_EXCLUDE` to the same list.
3. `pnpm openmapx services enable openconditions-ingest-heavy`, then `pnpm openmapx services start openconditions-ingest openconditions-ingest-heavy`.

Started before the primary has been recreated, the feeds process stops at
boot (the primary still polls its feeds) and its restart policy retries once
the primary has. To undo:

1. Disable `openconditions-ingest-heavy`, clear the primary's
   `OPENCONDITIONS_INGEST_FEEDS_EXCLUDE` and start the primary again.
2. Remove the feeds process's volume (`openmapx-openconditions-ingest-heavy-data`),
   which deletes the payloads it archived; nothing else would evict them.
3. In the primary container, preview the missing payloads for the retired feeds. Replace `nl-ndw-flow` with their space-separated IDs.

   ```sh
   node dist/raw.js forget-missing nl-ndw-flow
   ```

4. Check the counts and confirm that you intentionally retired the volume. If the archive is temporarily unavailable, restore access first. Only after confirming the loss, mark those payloads evicted.

   ```sh
   node dist/raw.js forget-missing nl-ndw-flow --apply
   ```

   The command refuses to run in a feeds process and skips feeds that another live process still polls.

Outside OpenMapX, use the `heavy` profile of the [Compose deployment](../../deploy/compose/README.md#optional-services), or run a second container of the image beside the first, with
its own volume:

```yaml
ingest-heavy:
  image: ghcr.io/openconditions/ingest:latest
  restart: unless-stopped
  mem_limit: 6g
  env_file: .env # DATABASE_URL, OPENCONDITIONS_INSTANCE_ID, the credentials
  environment:
    OPENCONDITIONS_INGEST_ROLE: feeds
    OPENCONDITIONS_INGEST_FEEDS: nl-ndw-flow,nl-ndw-charging
    OPENCONDITIONS_INGEST_FEEDS_EXCLUDE: ""
    OPENCONDITIONS_RAW_DIR: /data/raw
    OPENCONDITIONS_STATE_DIR: /data
  volumes:
    - ingest-heavy-data:/data
  depends_on:
    ingest:
      condition: service_healthy
```

and give the primary `OPENCONDITIONS_INGEST_FEEDS_EXCLUDE: nl-ndw-flow,nl-ndw-charging`.

## Rolling deployments

By default, stop the old process, wait for it to exit and start its replacement. This briefly interrupts service and works with all supported upgrades. Use this order for the first deployment, to enable or disable handover, and whenever the schema, catalogue, feed assignments or stored data formats change. Stop all ingest processes before a [database upgrade](../../docs/backup-restore-upgrade.md#upgrading). Leave `OPENCONDITIONS_INGEST_HANDOVER_MS` unset or set it to `0` so ingest runs migrations and refreshes grants.

OpenMapX sets the timeout to `0` for both managed ingest services. Their shared database role has a [20-connection limit](../../docs/database-migrations.md#connection-budget).

For a standalone platform that waits for a new listener or a successful HTTP check before stopping the old process, enable handover for compatible restarts and releases.

1. With the database already migrated, stop the current process and start it with `OPENCONDITIONS_INGEST_HANDOVER_MS=120000`. This gives the replacement two minutes to take over. Allow more time than the platform's health checks, traffic switch and shutdown grace period combined. Use a direct PostgreSQL connection and allow capacity for both processes. Ingest appends an assignment and process ID to the writer, API and maintenance pool names so it can wait for old sessions in `pg_stat_activity`. Leave `application_name` out of `DATABASE_URL`.
2. Keep one replica per assignment and replace one process at a time. Give the replacement the same setting, database, instance ID, secrets key, credentials, role, catalogue and feed selection. Both processes must support handover. Rolling startup checks the installed migration version and skips migrations. A different catalogue or assignment cannot take over an overlapping claim. With `OPENCONDITIONS_FEEDS_REMOTE_ENABLED=true`, each startup fetches the remote bundle again. Pin the same content for the rollout or stop the old process first if the bundle changed.
3. Check the replacement's listening port or use `GET /status` and accept HTTP 200. While the old process owns the work, the new one reports `"work": "standby"`. A standby primary can serve API requests, including on-demand reads. A standby feeds worker serves only its health check. Waiting for `active` here would block the rollout.
4. Switch traffic and send the old process `SIGTERM`. It stops timers, drains work and holds the claims until exit. The replacement waits for all claims and previous database sessions, refreshes the catalogue on the primary, closes abandoned polls and starts its jobs. Confirm `"work": "active"` on the replacement and check that poll times advance on the primary's `GET /feeds/status`. Polling can pause during the handover.

Allow enough shutdown time for long database statements to finish. A forced kill can leave SQL running after the claims connection closes. Rolling pools request a client connection check every second. If a previous session is still present when the handover times out, check `pg_stat_activity` for the pool names above and wait for that session to end before retrying.

If the replacement fails before you stop the old process, keep traffic on the old one and stop the replacement before retrying. Only one replacement can wait for an assignment. A timeout stops the replacement and releases any claims it acquired. If the old process has already stopped, restart one compatible instance and check its status and poll times. Ingest exits if it loses the claims connection. Configure the platform to restart it. For an incompatible upgrade, disable start-first deployment or scale down to zero before starting the new version.

## Feed sources — layered delivery

The feed set is **operational data**, loaded at boot from three layers and
merged by feed `id`:

1. **Baked-in defaults** — the feed catalogue (`feeds/<domain>/<region>.jsonc`,
   see [`feeds/README.md`](../../feeds/README.md)) shipped in the image.
2. **Operator-mounted overrides** — a mounted directory laid out like `feeds/`,
   read at boot; add or override a feed with **no rebuild**.
3. **Optional remote-pull** — pull region files from a remote bundle (such as a
   published `atlas/<domain>.json`). **Off by default.** The remote source is
   untrusted: the bundle is checked like the baked catalogue, every URL is
   egress-guarded, and the last good bundle is kept so the instance survives
   the remote being down.

Precedence when the same `id` appears in more than one layer:
**mounted > remote > baked-in**.

### Settings

All optional. These are non-secret operational settings (not credentials).

| Env var                               | Meaning                                                                                                    | Default              |
| ------------------------------------- | ---------------------------------------------------------------------------------------------------------- | -------------------- |
| `OPENCONDITIONS_FEEDS_DIR`            | Directory laid out like `feeds/` whose feeds add to or override baked-in ones by `id` with **no rebuild**. | unset (no overrides) |
| `OPENCONDITIONS_FEEDS_REMOTE_URL`     | URL of a remote feed bundle (such as a published `atlas/<domain>.json`) to pull region files from.         | `""`                 |
| `OPENCONDITIONS_FEEDS_REMOTE_ENABLED` | `"true"` opts the instance into remote-pull. Anything else = **off**.                                      | off                  |

When remote-pull is enabled, the last good bundle is kept at
`${OPENCONDITIONS_STATE_DIR:-/data}/feeds/remote-snapshot.json` so the
last-known-good feed set is always available. Mount a volume at the state dir to
persist the snapshot across restarts.

Under OpenMapX the service mounts one volume, `openmapx-openconditions-ingest-data`,
at `/data`, and `service.json` puts the raw archive (`/data/raw`), the nightly
archive (`/data/archive`) and the state dir (`/data`) on it. OpenMapX mounts no
directory of the operator's, so `OPENCONDITIONS_FEEDS_DIR` is not a field there:
a custom catalogue comes through the remote feed bundle.

## Raw payloads

Every decoded response a poll receives is archived once, as a zstd blob at
`$OPENCONDITIONS_RAW_DIR/<source_id>/<yyyy-mm-dd>/<sha256>.zst`, and indexed in
`conditions.raw_payload`. A response already archived is only counted again. The
archive is a bounded replay cache for parser bugs, not history: see
[`docs/storage.md`](../../docs/storage.md#raw-payloads) for the tiers and the cap.
A feed whose catalogue `rights.retention` is `false` is never archived. When unset, the hot window defaults to 48 hours (`OPENCONDITIONS_RAW_HOT_HOURS`). The newest three payloads per source and [protected payloads](../../docs/storage.md#raw-payloads) can remain indefinitely, even under space pressure.

| Env var                                    | Meaning                                                                       | Default      |
| ------------------------------------------ | ----------------------------------------------------------------------------- | ------------ |
| `OPENCONDITIONS_RAW_DIR`                   | Archive root; `service.json` sets it to `/data/raw`, on the service's volume. | `./data/raw` |
| `OPENCONDITIONS_RAW_MAX_BYTES`             | Cap on the archive's stored bytes; `0` = no cap.                              | 10 GiB       |
| `OPENCONDITIONS_RAW_HOT_HOURS`             | Every distinct payload is kept this long.                                     | 48           |
| `OPENCONDITIONS_RAW_THIN_DAYS_SITUATION`   | Situation feeds then keep one payload an hour this long.                      | 14           |
| `OPENCONDITIONS_RAW_THIN_DAYS_OBSERVATION` | Flow feeds then keep one payload an hour this long.                           | 7            |
| `OPENCONDITIONS_RAW_ZSTD_LEVEL`            | zstd compression level.                                                       | 9            |

`pnpm --filter @openconditions/ingest raw <command>` runs the archive's
commands against `DATABASE_URL`:

- `raw pin <hash> [--fixture <name>] [--source <id>]` keeps a payload whatever
  eviction would do (a golden fixture, a disputed record); `raw unpin <hash>`
  hands it back.
- `raw gc [--dry-run]` runs eviction now, or only reports what it would evict.
- `raw forget-missing [<source>...] [--apply]`, in the primary, counts the held
  payloads whose blob is not in its archive (those of a retired
  [second ingest process](#a-second-ingest-process)), and with `--apply` marks
  them evicted.
- `raw replay <source> --from <time> [--to <time>]` re-parses each archived
  published poll of an event feed with the current parser and lists, per poll,
  the situations that read the same, changed, new or gone against what that poll
  stored. It writes nothing; see
  [`docs/storage.md`](../../docs/storage.md#replay).

## Offline feed inspection

`pnpm --silent --filter @openconditions/ingest inspect-feed <source> --at <time> --payload <file>`
connects a captured situation payload to its parser drafts, canonical validation,
effect states and actual GeoJSON/TraFF/DATEX output. It makes no network requests
and requires no database or acquisition credentials. See the
[feed-inspection guide](../../docs/feed-inspection.md) for reproducible samples,
rights/omission diagnostics and the path into raw replay, histories and binding
readiness. Canonical previews are synthetic; this does not simulate ingestion.

## Record history

`OPENCONDITIONS_HISTORY_DAYS` (default 7) is how far back the history API
reaches: older revisions are pruned with every sweep (a record's latest stays),
and a record tombstoned longer ago is purged. Hourly rollups are kept
`OPENCONDITIONS_ROLLUP_HOURLY_DAYS` (35), daily ones
`OPENCONDITIONS_ROLLUP_DAILY_DAYS` (400). A poll holding more than
`OPENCONDITIONS_MAX_OBSERVATIONS_PER_POLL` readings (1 000 000) or 100 000
records of one class is refused whole. A process remembers what each polled
series holds, so a reading a poll restates unchanged is checked against its
row instead of read back; `OPENCONDITIONS_LATEST_CACHE_MB` bounds that memory
(default 8% of the heap limit, `0` off). A source is cached whole or not at
all: one that does not fit the remaining budget is logged once and read back
every poll.

## Database write batches

`OPENCONDITIONS_DB_WRITE_BATCH_SIZE` (1 to 1000, default 1000) is the most rows one bulk statement storing records, canonical features or readings sends; a few statements that send only ids and small values are not split. A smaller batch lowers the memory PostgreSQL needs for one statement of large records, and can lengthen the write; the poll stays one transaction. Any other value stops the start. See [write batches](../../docs/storage.md#write-batches).

## Credentials

Most feeds are credential-gated: the scheduler skips a feed until all of its
variables are set. See [`docs/feed-credentials.md`](../../docs/feed-credentials.md)
for how to obtain each key, and `.env.example` for the full list. Credential
metadata is generated — run `pnpm gen:credentials` after changing a feed's
credentials or auth.

The OpenStreetMap feeds, road imports and maxspeed lookups share `OVERPASS_URLS`, a comma-separated list of base or interpreter URLs. Ingest tries the next URL on connection failure, timeout, HTTP 429 or 5xx. Any other response ends the search. Standalone ingest uses `OVERPASS_URL` if the list is empty. With neither set, it tries `https://overpass-api.de` then `https://overpass.kumi.systems`.

On managed OpenMapX installs the Overpass grant overrides both fields on each ingest worker. It lists enabled local engines in the configured order, followed by the two public hosts only when **Allow public Overpass API** is on. With no permitted destination, queries fail locally. Reapply the ingest services after changing either setting.

Ingest permits direct POSTs to the granted local interpreters and refuses their redirects. For any other private host, including standalone installs, add its name to `OPENCONDITIONS_EGRESS_ALLOWED_HOSTS` only if you trust it for all feeds.

### OAuth2 logins

A feed with `oauth2-authorization-code` auth (EUMETSAT's Sentinel-3 fires) reads an account the operator logs in once, not a key: its grant lives in `conditions.oauth_grant`, which the service renews itself (see [`feeds/README.md`](../../feeds/README.md#credentials)). Its access and refresh tokens are stored encrypted with `OPENCONDITIONS_SECRETS_KEY`. The commands run against `DATABASE_URL` with that key, both read from the container's environment, in the image as `node dist/feed-auth.js <command>`, in a checkout as `pnpm --filter @openconditions/ingest feed-auth <command>`:

- `login <grant>` prints the provider's login URL and asks for the
  authorization code the page shows after the login; paste it at once, as it
  lapses within minutes. Run it with a terminal:
  `docker compose exec -it ingest node dist/feed-auth.js login eumetsat`
  (the compose service is `openconditions-ingest` under OpenMapX).
- `import <grant>` reads a refresh token obtained elsewhere from stdin, never
  from the command line or the environment, spends it on one refresh to prove
  it and stores the refresh token that refresh returned:
  `docker compose exec -T ingest node dist/feed-auth.js import eumetsat < token-file`.
- `status [<grant>...]` shows whether a login is stored, until when the access
  token is valid, when the refresh token was issued and until when the
  provider honours it, and the last error; it never prints a token.

A feed whose grant has no login, or whose refresh token the provider refused
(30 days unused, or revoked), fails each poll with the `login` command in its
status error and sends the provider nothing until the operator logs in again.
A token request that fails otherwise (the provider down) is retried at the
next poll.

## Speed history

A flow poll writes its sites, readings and derived congestion through the
record writer in one transaction with the poll's status. Every site-level
speed goes to the partitioned observation history (`traffic.speed` keeps one
day of raw readings, the input of its hourly rollup); volumes, occupancy and
readings about a lane or vehicle class only update the latest row. The record jobs roll finished
hours up into `observation_rollup_hourly` (sparse 2 km/h speed histograms,
35 days), six hours after an hour ends. A reading that arrives after its hour
was rolled up stays in the raw history but never reaches the rollup; the poll
counts it (`pastRollup`, logged per source). A day of raw history is dropped
only once the rollup has passed it.

Segment fusion keeps a declared traffic level for 15 minutes after the site last confirmed it. An unchanged response renews only the sites in the last publication. Barcelona TRAMS status 0 reports an unknown level, clearing the sensor’s previous congestion on the next fusion pass. After migration `0003_flow_confirmation`, existing levels age from their reading time until a payload confirms them.

The nightly baseline job (native Fintraffic constants, derived p85 free flow,
OSM maxspeed fallback) and the weekly segment profiles read the hourly rollup;
both key measurement sites by the subject key of their speed series
(`feature:<featureId>`). Free-flow baselines ignore readings below 2 km/h
(bin 0), so a standing queue does not drag a site's free flow down.

## Public stream reconnects

The public `/stream` starts a replacement view on every connection. Clear that
subscription's previous IDs on each successful `open`, including reconnects;
`Last-Event-ID` does not resume missed events. The stream has no initial snapshot
completion marker and can truncate at 20,000 situations. See the
[reconnect investigation and consumer contract](../../docs/public-stream-reconnect.md)
for lifecycle tests, measured costs and the decision to defer durable public replay.
