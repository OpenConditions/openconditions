# OpenConditions

OpenConditions collects live conditions from independent publishers, stores them in PostgreSQL with PostGIS and serves them through a common HTTP API. Use it to put roadworks on a map, read charging station availability or supply a routing engine with closure data.

Start with the [documentation](docs/README.md), [find a feed](https://openconditions.org/feeds/) or [get help](SUPPORT.md). See [releases](https://github.com/OpenConditions/openconditions/releases) for published versions.

## Quick start

If you have access to a server, [read its API](docs/api.md). To try OpenConditions on your machine, [start one feed](docs/getting-started.md) with Node.js, pnpm and a disposable PostGIS database. You'll get a local API at `http://127.0.0.1:4100`.

For a persistent installation, check [Docker Compose requirements](docs/compose.md) first. The pinned **0.12.0** ingest image lacks the database preparation command used by the Compose example on `main`. Use matching files and images from a compatible release.

## Public API

Check `/sources` for the server's catalogue and `/coverage` for current data. Read [situations and observations](docs/api.md), [follow changes](docs/public-stream-reconnect.md) or [use road data for routing](docs/routing.md). The running service describes its endpoints at `/openapi.json`.

## Using OpenConditions with OpenMapX

[Install the extension](docs/openmapx.md) to run local services or read public observations from another operator. Choose which feeds to poll before you start. The default local installation can contact publishers outside your map area.

## Architecture

The [ingest service](docs/how-it-works.md) runs the API, polls feeds and manages the `conditions` schema. It can run alone. Add [crowd reports](docs/contributions.md), [federation](docs/federation-onboarding.md) or a [second ingest process](docs/ingest.md#a-second-ingest-process) if you need them.

### The instance ID

Choose a [permanent ID](docs/identity.md#the-instance-id) before the first start. Keep it across upgrades and restores.

### Secrets encrypted at rest

Keep a separate recovery copy of the [secrets key](docs/identity.md#secrets-encrypted-at-rest). Check the [backup and recovery guide](docs/backup-restore-upgrade.md) before updating.

## License

The [root license](LICENSE) is AGPL-3.0-or-later. See the [code inventory](LICENSING.md#code-inventory) for the Apache-2.0 libraries and OpenLR resolver. Each feed keeps its [source terms and attribution requirements](docs/licensing.md). OpenStreetMap-derived data is subject to the ODbL. The [trademark policy](https://openconditions.org/trademark) covers the project name and logo.

## Contributing

[Set up a checkout](docs/development.md), [add a feed](docs/adding-feeds.md) or [edit a guide](docs/documentation.md). Read [Contributing](CONTRIBUTING.md), the [CLA](CLA.md) and the [Code of Conduct](CODE_OF_CONDUCT.md). Report vulnerabilities through [Security](SECURITY.md).
