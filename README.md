# OpenConditions

> Open, federated, self-hostable **live-conditions data commons** — the dynamic layer that complements
> OpenStreetMap's static map: road incidents, roadworks, closures, hazards, and congestion today; transit
> occupancy, place busyness, and a crowd-sourced reporting layer later.

OpenConditions aggregates public road-condition feeds into one canonical model, stores them in PostGIS, and
re-emits them in the standard wire formats the wider ecosystem already speaks. Its reference consumer is
[OpenMapX](https://openmapx.com) — the hungry first-party consumer every prior project in this space lacked —
but the data and the libraries are designed to be reused anywhere.

## Status

Road domain, v0.1:

- **Live feeds:** NDW (NL), Die Autobahn (DE), Fintraffic / Digitraffic (FI), DriveBC (CA), WZDx (US) and
  511NY (US-NY, with its winter road conditions and message signs, granted under NYSDOT's access agreement),
  spanning DATEX II, Open511, WZDx GeoJSON and Castle Rock CARS — plus government point-sensor **traffic flow** (speed,
  volume, occupancy, level of service) from 24 flow feeds, among them Fintraffic (FI), WebTRIS (GB),
  NYC DOT (US-NY), NDW (NL), OHGO (US-OH, keyed) and Trafikverket (SE, keyed), as measurement sites and
  their readings. Congestion is computed from a self-derived free-flow baseline (85th
  percentile), with native reference speeds where a feed ships one and OSM `maxspeed` as a day-one proxy.
  See [docs/speed-coverage.md](docs/speed-coverage.md).
- **Emitters:** a paged record API, GeoJSON, JSON-LD, TraFF, CIFS (XML & JSON), DATEX II, Valhalla exclusions, and an SSE stream —
  all public, rate-limited, and bbox-filterable.
- **Graph binding:** road situations, and effects with a location of their own, are bound to the directed
  OSM segment spine (`way_id:f|b` spans with confidence); see [docs/graph-binding.md](docs/graph-binding.md).
- **Fuel domain:** station fuel prices from Tankerkönig (DE), E-Control (AT), Prix Carburants (FR), MITECO (ES)
  and OpenStreetMap, as features with per-grade price components; the Tankerkönig, E-Control and OpenStreetMap feeds are
  fetched on demand for the area a read asks about.
- **Parking domain:** car parks, garages and lorry parks with their spaces by kind, live occupancy and tariffs
  from 23 feeds in 13 countries, among them MobiData BW (DE, with Toll Collect's lorry parks Germany-wide),
  Mobidrom NRW (DE), RDW and NDW (NL), SBB and Basel (CH), HDB (SG) and OpenStreetMap, read on demand. A
  publisher's plain GeoJSON, JSON or CSV table is mapped in the catalogue with no code; see
  [feeds/README.md](feeds/README.md#generic-layouts).
- **Charging domain:** charging sites with their charge points (EVSEs), connectors, live charge-point status and
  tariffs from 24 feeds (a 25th, Poland's EIPA, waits for its registration): access points and registers
  covering 21 countries (OCPI from NDW, MobiData BW and Via
  Lietuva; OICP from BFE; DATEX II from DGT and NAP Slovenija; the Bundesnetzagentur register, the French IRVE
  base, AFDC for the US and Canada, NOBIL for Norway and Sweden, and more), Open Charge Map and OpenStreetMap,
  the last two read on demand.
- **Cameras domain:** traffic, weather and landscape cameras with their views and each view's latest still
  from 21 feeds: Digitraffic (FI), Trafikverket (SE), Statens vegvesen (NO), Vegagerðin (IS), DGT (ES),
  Ontario 511 (CA), the Transport Department (HK), Live Traffic NSW (AU), TDX (TW), TfL (GB), Caltrans, the
  National Park Service, ODOT TripCheck, 511NY and five IBI 511 states (US), and Windy and OpenStreetMap, the last two
  read on demand. Each feed whose records carry proxyable stills declares the hosts they come from, which
  `GET /sources` serves for a consumer's image proxy (`osm-cameras` and `us-nps-cameras` declare none), and an OpenStreetMap webcam links with the publisher's camera it stands beside.
- **Hazards domain:** weather and civil-protection warnings as CAP alerts in every language they carry, from
  the NWS (US), ECCC (CA), DWD (DE) and MeteoAlarm (38 more European countries); wildfire perimeters and incidents from NIFC (US) and burnt areas from EFFIS (EU); satellite
  fire pixels from NASA FIRMS (VIIRS and MODIS, worldwide) and EUMETSAT (Sentinel-3 SLSTR, worldwide, with a
  free account the operator logs in once), one `fire.frp` reading each, swept 72 hours after detection and
  counted in cells by `GET /observations/grid`; NOAA HMS smoke (North America); USGS earthquakes, read by time
  window; and NASA EONET and GDACS natural events: 12 keyless feeds and one with a login.
- **Weather domain:** road weather stations with their current air and road-surface measurements from Fintraffic
  Digitraffic (FI): temperature, dew point, humidity, visibility, wind, precipitation, and per surface sensor the
  surface state, temperatures, freezing point, water film, salt, friction, snow and ice, each sensor its own
  channel and series; each station's maintenance state as its `device.status`.
- **Vehicles domain:** where Finland's state road maintenance vehicles are and what they do, from
  Digitraffic's maintenance tracking each minute: anonymous `vehicle.position` readings (the publisher names no
  vehicle) with the bearing, the plough and spreader the tasks imply, the task codes and a trail of the last ten
  minutes, one per vehicle: each stands until the vehicle moves on, or ten minutes from its report.
- **Border domain:** land border crossings and the wait in each inspection queue, from CBP (every U.S. port on
  the Canadian and Mexican borders, by lane type and programme) and CBSA (the Canada-bound waits at the 30
  busiest crossings). Neither publishes coordinates: a vendored table places each port at its crossing's
  Wikidata item (CC0), so the two agencies' features of one crossing share a place.
- **OpenMapX integration:** ships as an installable extension (the ingest and contributions services, serving
  the roads, fuel, parking, charging, cameras, hazards, weather, vehicles and border domains); OpenMapX reads all but weather, vehicles and border through its built-in OpenConditions integration.
- **TMC location tables:** publishers that send Alert-C location codes instead of coordinates are placed
  against the published national table (Germany's LCL 22.0, CC BY 4.0), behind a strict table-version guard.
  Dutch VILD 6.13.A adds a separate coarse point fallback, excluded from routing and XML exports.
  See [docs/tmc-location-tables.md](docs/tmc-location-tables.md) and the
  [Polish/Dutch location research](docs/location-reference-research.md).
- **OpenLR resolver:** built and tested, but **dormant** — no open feed currently carries OpenLR (the open
  feeds use coordinates or Alert-C/TMC). It activates when an OpenLR-bearing source is configured.

## Architecture

Road events are stored as model situations, each with its effects and revisions ([model](docs/model.md),
[storage](docs/storage.md)); flow feeds write measurement sites as model features and their speeds,
volumes and levels of service as model observations (the latest reading per series, a partitioned history
and hourly rollups).
Three layers:

```
packages/            libraries and support packages (see LICENSING.md)
  model/             kernel types, taxonomy registry, validation, JSON Schema and docs generation
  model-registry/    the assembled production registry and its published JSON Schemas
  model-*/           one registry module per domain: roads, parking, fuel, charging, hazards, border,
                     facilities, maritime, vehicles, weather
  core/              canonical model, severity, freshness, read helpers, DB schema/migrations (./server)
  ingest-framework/  feed descriptors, credentials, guarded fetch, catalogue resolvers, licences, domain plugins
  roads/             road parsers (DATEX II / Open511 / WZDx / CIFS and more), the roads domain, TMC location tables
    bind/            event → segment resolver + evaluation corpus
  parking/ fuel/ charging/ cameras/ hazards/ weather/ vehicles/ border/
                     each domain's parsers and its ingest domain
  datex2/            DATEX II decoding shared by the domains (XML, publications, value decoders)
  ocpi/              OCPI wire types, decoders and dialects
  openlr/            OpenLR binary decode + resolver client
  publishers/        outbound emitters (GeoJSON, JSON-LD, TraFF, CIFS, DATEX II, SSE, Valhalla)
  storage/           the source catalogue and the record writer (AGPL-3.0-or-later)
  contrib-core/      the signed, portable crowd report and sub-claim format
  federation/        instance identity: Ed25519 keys, the actor document, the pinned peers registry
  probe-spike/       non-production feasibility spike for private probe submission (AGPL-3.0-or-later)

services/            deployable services (AGPL-3.0-or-later except the OpenLR resolver)
  ingest/            Fastify: fetch → parse → write records, bind + public record API and routing outputs; ships
                     the OpenMapX service.json so `repos add` can install it
  contributions-api/ crowd report intake and evidence-state recompute
  federation/        the instance actor document and peer discovery
  openlr-resolver/   Python/FastAPI OpenLR → geometry map-matcher (Apache-2.0, dormant)
```

The ingest service owns and migrates the `conditions` schema itself, idempotently, on boot. The contributions and federation services apply no migrations: they wait at boot until the schema reaches their version (see [database migrations](docs/database-migrations.md#who-migrates)). If you run the services yourself, read [how to back up, restore and upgrade them](docs/backup-restore-upgrade.md).

Behind a reverse proxy or a CDN, name the proxies the services may take client addresses from: see [running behind reverse proxies](docs/reverse-proxies.md).

Instances federate their records with each other: the [federation onboarding guide](docs/federation-onboarding.md) covers running and peering an instance, and the [federation wire protocol](docs/federation-protocol.md) specifies what instances exchange.

## Quick start

The [standalone Docker Compose deployment](deploy/compose/README.md) needs a release that includes database preparation. The 0.12.0 image lacks that command. To run from source, follow the steps below.

Requires Node 24+ and pnpm 11+ (and a reachable PostGIS).

```bash
pnpm install
pnpm build

# Once: the secrets key, kept in a file Git ignores and reused on every start.
[ -f .secrets-key ] || (umask 077 && openssl rand -hex 32 > .secrets-key)

DATABASE_URL=postgres://postgres:postgres@localhost:5432/openconditions \
OPENCONDITIONS_SECRETS_KEY_FILE="$PWD/.secrets-key" \
OPENCONDITIONS_INSTANCE_ID=dev.localhost \
  pnpm --filter @openconditions/ingest dev
```

The service applies its migrations, starts polling the enabled feeds, and serves on `:4100`. Keep `.secrets-key`: a start with another key refuses to read what the first one stored (see [secrets encrypted at rest](#secrets-encrypted-at-rest)). Keep the instance id too: the database is sealed to it (see [the instance id](#the-instance-id)).

### Public API

Road situations, measurement sites and facilities (features), tariffs (offers) and readings
(observations) are served as model records ([model](docs/model.md)). Collections take the same
filters (`bbox=west,south,east,north`, `kind`, `type`, `domain`, `source`, `origin`, `at`; situations
also `minSeverity`, `horizonDays`, `subtype`, a time window `from`/`to` that includes ended ones, and
`simplify` for lighter geometry; readings `property` and `since`) and are paged by a keyset cursor: follow
`next` (JSON) or the `Link: rel="next"` header (DATEX II) until there is none.
TraFF is a [complete bounded feed](docs/traff.md), with no page controls or continuation header. `canonical=1` serves the
canonical view: one feature per cluster of features several sources describe, and the fused reading of
a property several sources or the crowd report. Everything is rate-limited; `GET /openapi.json`
describes it all, the routing, speed and status products (`/feeds/status`, `/valhalla/exclusions.json`,
`/segments.geojson`, `/segments/speed.csv`, `/segments/profiles.json`, `/segments/conditions.json`)
included, and [storage](docs/storage.md#read-api) says what each route reads.

Paths never break. A path keeps its meaning, and its responses may gain members but never lose or
change one. A breaking change gets a new path, and the old path keeps serving its contract, so the
paths carry no version prefix.

| Endpoint                             | Content                                                                                                                        |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------ |
| `GET /situations`                    | Situations as JSON records `{records, next}`                                                                                   |
| `GET /situations.geojson`, `.jsonld` | The same as GeoJSON, or GeoJSON-LD (SOSA/Schema.org `@context`)                                                                |
| `GET /situations/{id}`               | One situation with its evidence and graph binding                                                                              |
| `GET /features`                      | Features as JSON records; components with `expand=components`, the canonical view with `canonical=1`                           |
| `GET /features.geojson`, `.jsonld`   | The same as GeoJSON, or GeoJSON-LD                                                                                             |
| `GET /features/{id}`                 | One feature with its components and its canonical cluster (a canonical id serves the cluster)                                  |
| `GET /offers`, `/offers/{id}`        | Tariffs as JSON records, or one                                                                                                |
| `GET /observations/latest`           | The reading in effect of every series, paged by series                                                                         |
| `GET /observations/grid`             | Current numeric readings of one property since an instant, counted, summed and maximised per cell                              |
| `GET /observations`                  | One series (`subject`, `property`, `qualifiers`, `from`, `to`): raw readings, or hourly/daily rollups beyond the raw retention |
| `GET /history/{class}/{id}`          | A record's revisions and what changed                                                                                          |
| `GET /traff.xml`                     | [Complete TraFF 0.8 feed](docs/traff.md) (up to 20,000 candidate situations / 32 MiB; narrow filters on 413)                   |
| `GET /datex2/situations.xml`         | DATEX II v3 SituationPublication, one record per effect ([status](docs/datex-conformance.md))                                  |
| `GET /stream`                        | Server-Sent Events: live situations, then each change and removal                                                              |
| `GET /valhalla/exclusions.json`      | Valhalla `exclude_locations` / `exclude_polygons` and speed caps                                                               |
| `GET /segments/conditions.json`      | Bound effects in force, keyed by directed OSM way spans (routing feed)                                                         |
| `GET /taxonomy`, `/schemas/{path}`   | The running registry and its JSON Schemas                                                                                      |
| `GET /coverage`                      | Live records per country, kind and access mode; live series per property                                                       |
| `GET /status`                        | health (unlimited)                                                                                                             |

The GeoJSON-LD variants extend the [GeoJSON-LD 1.1](https://geojson.org/geojson-ld/) context and
need a JSON-LD 1.1 processor. Each feature's `id` is its record's `https://openconditions.org/id/`
IRI, and the record id stays in `properties.id`.

## Using OpenConditions with OpenMapX

OpenMapX can route without OpenConditions. Leave the extension uninstalled if you do not need its observations or closure avoidance.

For either installation below, run the preview on the host. Review the code, grants, shared credentials and **Optional services to start**. Replace `<fingerprint>` with the confirmation from that preview. If you change which services to skip, preview again.

### Run locally

Choose a stable DNS name for [the instance id](#the-instance-id) and leave `remoteEndpoint` empty. Replace `maps.example.org` with your own name.

```bash
openmapx ext preview openconditions
openmapx ext install openconditions --confirmation "<fingerprint>" --set instanceId=maps.example.org
```

OpenMapX starts `openconditions-ingest` and `openconditions-contributions-api` by default. Check their health in **Admin → System → Services** and look for an observation where your feeds have coverage. Federation and [heavy ingest](services/ingest/README.md#a-second-ingest-process) stay off until you enable them. Configure the heavy process’s `OPENCONDITIONS_INGEST_FEEDS` before enabling it.

### Read another operator’s public data

Choose a trusted OpenConditions API base URL. Use HTTPS without credentials, a query or a fragment. Check that the base serves `/status` and `/sources`. Review the operator’s privacy and data terms. OpenMapX sends that server map and route areas, filters and record IDs. It requests public data only and never sends the local operator token.

To run without local services, skip both defaults in the preview and the install. Replace the example URL with the operator’s API base URL.

```bash
openmapx ext preview openconditions --skip-service openconditions-ingest --skip-service openconditions-contributions-api
openmapx ext install openconditions --confirmation "<fingerprint>" --skip-service openconditions-ingest --skip-service openconditions-contributions-api --set remoteEndpoint=https://conditions.example.org/api
```

**Disable `crowd-reports` in Admin → Integrations** whenever you skip the contributions API. Otherwise the report button stays visible and submissions fail. Reports always go to the local contributions API. The remote endpoint supplies observations only. It does not provide Data Manager’s local traffic feed, Martin’s flow tiles or federation.

In **Admin → Settings**, configure [remote extension operations](https://github.com/OpenMapX/openmapx/blob/main/docs/docs/administration/community-extensions.md#read-public-data-from-another-server). Approve discovery, check the source list and then approve queries. If you run the two services on separate machines and want to keep ingest private, [protect the read endpoint with a proxy](docs/reverse-proxies.md#protect-remote-reads-from-openmapx). This requires an OpenMapX host with support for authenticated remote operations. Older hosts support only public HTTPS endpoints without authentication.

### Change or update an installation

An update from 0.10.0 keeps the selected services, including local ingest and contributions, along with your instance ID and secrets. Keep the instance ID unchanged. A reinstall applies the defaults again, so repeat both skip flags for a remote-only reinstall.

Set `remoteEndpoint` under **Admin → Extensions → Installed → OpenConditions → Settings** to switch reads for road conditions, fuel, parking, charging, cameras, signs, road weather, service vehicles, border crossings and hazards. A remote endpoint takes precedence even during an outage. Setting it leaves running services alone. Clear it to return to local reads. If you leave the endpoint empty and skip ingest, the OpenConditions integration reports **unconfigured**, registers no providers and makes no requests. An invalid endpoint also leaves it idle.

Check `openmapx ext preview --help` for `--skip-service`. Older extension hosts without this option also advertise platform `1.0`. They ignore the install defaults and leave both services off on a fresh install. Omit the skip flags on those hosts. For local data, set `instanceId` at install, then run `openmapx services enable openconditions-ingest` and `openmapx services start openconditions-ingest`. Once ingest is healthy, enable and start `openconditions-contributions-api` the same way. After manual selection changes run `openmapx services start api`, then `openmapx services start data-manager` and `openmapx system converge`.

### Local settings and credentials

OpenMapX shares these settings across the local components that use them:

- `secretsKey`, `grantSecret`, `reviewerToken`, `relayToken` and `operatorToken` are secrets the platform generates once, at install, and keeps across updates and across a reinstall after an uninstall that kept the data. The secrets key reaches all four services (see [secrets encrypted at rest](#secrets-encrypted-at-rest)); the grant secret and the reviewer token reach the contributions API; the relay token reaches the contributions API and the `crowd-reports` integration; the operator token reaches both ingest services, the `openconditions` integration and data-manager's `road-conditions-feed` capability, so local reads use the operator scope. Each secret reaches a service as a mounted file named by `<KEY>_FILE`. Nobody types or copies them, and a generated setting cannot be replaced by hand.
- `crowdLicense`, `crowdSourceUri` and `ingestFeeds` have defaults and can be changed in the extension's settings.

The database is OpenMapX's own. The services do not take a database URL as a setting: the platform provisions the roles their manifests request in `requests.database.roles`, `openconditions_ingest` (which creates and owns the `conditions` schema, shared by both ingest processes), `openconditions_contributions` and `openconditions_federation` (which use that schema), and mounts each service's connection as the file `DATABASE_URL_FILE` names. See [database roles and grants](docs/database-migrations.md#database-roles-and-grants).

For feed credentials and other service settings, look up the variables under **Admin → System → Services**. Keep the host’s `infra/docker/.env` private (mode `0600`). After changing credentials, run `openmapx services update openconditions-ingest`. See [ingest configuration](services/ingest/README.md#configuration-under-openmapx).

See OpenMapX's _Building an external extension_ guide for the full flow. A request to the ingest service's API carrying `Authorization: Bearer <OPENCONDITIONS_OPERATOR_TOKEN>` reads in the operator scope, which withholds nothing; without it a read is public-scope. Reads with a bbox fetch stale on-demand feeds first, waiting at most `OPENCONDITIONS_ON_DEMAND_DEADLINE_MS` (default 3000). See [services/ingest/README.md](services/ingest/README.md).

## The instance id

Every record an instance originates is named `oc:<class>:<instanceId>:<localId>`, federation peers know the instance by that id, and crowd votes are signed over record ids. The id therefore never changes once records exist. `OPENCONDITIONS_INSTANCE_ID` is required, with no default, on every OpenConditions service: the ingest service, the heavy-feeds ingest process, the contributions API and the federation service, all with the same value. It is a lower-case DNS name, labels of letters, digits and inner dashes up to 63 characters joined by single dots, at most 253 characters, for example the instance's public host name `maps.example.org`.

After migrating, the first ingest process to start seals the id in `conditions.instance_identity`, once. Every service then refuses to start with another id, naming the sealed one, and the contributions and federation services wait at start until the row is there. A service also refuses to start without the variable or with a value that is not a DNS name.

To use another id, for example after sealing a typo on the first start, start the OpenConditions data over: the stored records, the crowd's signed votes and every peer's copies carry the sealed id. Stop every OpenConditions service, drop the schema that holds all of it with `DROP SCHEMA conditions CASCADE` (as the ingest service's role, which owns it), set the new id on every service and start the ingest service first. Under OpenMapX the database is OpenMapX's own, so drop only the `conditions` schema, never the database. Deleting the one row of `conditions.instance_identity` instead is enough only while the ingest service is stopped and no record carries the old id yet: `feature`, `offer` and `situation` have no row with that `instance_id`.

## Secrets encrypted at rest

OpenConditions keeps three kinds of secret in its tables: the OAuth grants of feeds that need an account login (the access and refresh tokens, for example EUMETSAT's), the contributions API's token-issuer private keys, and the federation service's instance private keys. They are stored encrypted with AES-256-GCM under one key, `OPENCONDITIONS_SECRETS_KEY`. The OpenConditions tables never hold that key. Each value is bound to its table, column and row, so a value copied to another row does not decrypt. A dump of the OpenConditions tables therefore holds none of these secrets in clear.

The key is 64 hexadecimal characters; surrounding whitespace is ignored. Standalone, generate it once, for the ingest service, with `openssl rand -hex 32`; under OpenMapX the platform generates and projects it (see below). Every other OpenConditions service of the instance that reads these secrets gets a copy of that same value, never a newly generated one: the heavy-feeds ingest process, the contributions API and, when federation is enabled, the federation service. The ingest service's feed-auth command reads the ingest container's key. After migrating, the ingest service seals a fixed check value with its key in `conditions.secrets_key_check`, once. On a fresh install, whichever ingest process starts first, the ingest service or the heavy-feeds ingest process, seals its key, so start the ingest service first, or make sure every service holds the same key before the first start. Every other service waits for that row at start and refuses to start when its key does not open it, with an error saying that its key differs from the one the ingest service sealed. A service that needs the key also refuses to start without it or with a value that is not a key. At start each service decrypts every secret it keeps. A key that cannot decrypt one stops the start with a "wrong key" error that names the table and row, never the key or the value.

Where the key lives depends on how OpenConditions runs:

- **Standalone**, the key lives only where the operator puts it: a file named by `OPENCONDITIONS_SECRETS_KEY_FILE` (or the variable `OPENCONDITIONS_SECRETS_KEY` itself), and the operator's recovery set. A database backup holds only the encrypted secrets and is of no use for them without the key, as long as the key file stays out of the backup.
- **Under OpenMapX**, the extension's `secretsKey` setting is the key. The platform generates it once, at install, keeps it across updates and across a reinstall after an uninstall that kept the data, and projects the same value onto all four services, the optional ones included; OpenMapX mounts it as a file and sets `OPENCONDITIONS_SECRETS_KEY_FILE`. Nobody enters or copies it. OpenMapX stores it in its own tables, in the same database, encrypted with OpenMapX's secrets key (the file `infra/docker/secrets/secrets-key` its render generates). A full database backup therefore holds the OpenConditions key, encrypted, next to the secrets it protects. Such a backup is safe for these secrets only while OpenMapX's secrets key file stays out of it, which is how OpenMapX keeps that file: out of backups, in the recovery set.

Standalone, the OpenConditions secrets key belongs in your recovery set. Under OpenMapX, OpenMapX's secrets key does, together with a backup of OpenMapX's database, which holds the generated OpenConditions key. There is no tool to re-encrypt the secrets under a new key, so a lost key and a compromised key both mean starting over. Standalone:

1. Generate a new key and set it in every OpenConditions service.
2. Delete the rows of `conditions.secrets_key_check`, `conditions.oauth_grant`, `conditions.issuer_key` and `conditions.federation_instance_key`, then start the services; the ingest service seals the check row with the new key.
3. Log in to every OAuth grant again with the ingest container's feed-auth command (`node dist/feed-auth.js login <grant>`).

Under OpenMapX the generated key cannot be replaced by hand. OpenMapX creates a new one only when the extension is uninstalled with **Remove data** and installed again, which also deletes the `conditions` schema with all of the OpenConditions data; then log in to every OAuth grant again as in step 3.

The consequences go beyond the logins. The contributions API makes new issuer keys, and crowd tokens issued under the deleted keys no longer redeem. The federation service makes a new instance key, which changes this instance's federation identity: peers that pinned the old key no longer trust this instance until they pin the new one. A database backup taken before the restart brings back rows the new key cannot open, so a service started on such a restore stops with "wrong key" until the old key is back or the steps above are repeated.

## Crowd reporting

Pseudonymous contributors can augment the official feeds with signed
road-condition reports. Read [what crowd reporting is — and the guarantees we
deliberately do NOT make](docs/crowd-reporting-limitations.md) before relying on
it.

## Published artifacts

- Standalone library candidate: [`@openconditions/ocpi`](packages/ocpi/README.md), qualified through actual ESM/CJS/TypeScript tarball consumers. Registry publication is deferred; public availability and scope ownership are not established by package qualification. Other workspace libraries remain private until separately qualified.
- images: `ghcr.io/openconditions/ingest`, `ghcr.io/openconditions/openlr-resolver`
- **static archive:** a nightly [GeoParquet snapshot of the published view](docs/archive.md) —
  the mirrorable artifact for seeding a new instance or backfilling a federation peer
  (license/expiry/tombstone enforced, no raw crowd evidence, no probe staging)

The old tag publisher is retired. [Product qualification](docs/releases.md) is read-only and does not publish images, packages or releases; publication remains unavailable until a separately reviewed implementation lands.

## License

The [root license](LICENSE) is **AGPL-3.0-or-later**. It covers the ingest, contributions and federation services, the OpenMapX extension and integrations, and some internal packages. The [code inventory](LICENSING.md#code-inventory) lists the reusable libraries and standalone OpenLR resolver licensed under **Apache-2.0**.

[Source data](LICENSING.md#source-data-licensing) keeps each provider's license and attribution requirements. The ODbL applies to OpenStreetMap-derived data. Public exports through the API, federation, archive and emitters exclude restricted sources and require the record's own and upstream licenses to permit redistribution without share-alike terms.

The [Trademark Policy](https://openconditions.org/trademark) covers the OpenConditions name and logo.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for development setup and the quality bar, [SUPPORT.md](SUPPORT.md) for
where to ask questions, and the [Code of Conduct](CODE_OF_CONDUCT.md). Contributions are accepted under a
[CLA](CLA.md).
