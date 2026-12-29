# OpenLR resolver

Use this optional Python service when a road situation has an OpenLR line reference but no geometry. It matches the line to an OpenStreetMap graph in PostGIS. The bundled feeds work without it. For example, [ivm roadworks](../../feeds/roads/de.jsonc) can carry both coordinates and OpenLR. Ingest keeps the supplied geometry.

For Alert-C locations, see the [TMC location tables](../../docs/tmc-location-tables.md), including the Dutch VILD point fallback. The resolver's graph is also separate from the [road graph used for routing](../../docs/routing.md).

## Development

Run the commands below from `services/openlr-resolver`. The project requires Python 3.12 or later. CI and the lockfile compiler use Python 3.15.

```sh
python3 -m venv .venv
. .venv/bin/activate
python scripts/check_dependencies.py
python -m pip install --require-hashes --only-binary=:all: -r requirements-build.txt
python -m pip install --no-cache-dir --require-hashes --no-build-isolation -r requirements-dev.txt
python -m pip check
```

You can run `python -m pytest` without setting `DATABASE_URL`. The PostGIS tests start a disposable PostgreSQL 19 container. Local runs default to `OPENLR_POSTGIS_TESTS=optional` and skip those cases if Docker or Testcontainers is unavailable. A failed container start still fails the run.

To match CI, start Docker and run the complete checks.

```sh
ruff check . ../../scripts ../../packages/openlr/python
mypy app scripts tests ../../scripts ../../packages/openlr/python
OPENLR_POSTGIS_TESTS=required python -m pytest
```

Required mode fails if any case in [the PostGIS suite](tests/test_postgis_reader.py) is omitted or skipped. Use optional mode for a focused unit test. Empty and unknown mode values fail. Append `--junitxml=results.xml` to record PostgreSQL and PostGIS versions.

## Database roles

Use a disposable PostGIS database for the first run. Provision two login roles and keep their credentials outside the checkout. The builder owns the `openlr` schema and replaces its tables. The resolver only reads them. Neither needs the ingest account or superuser privileges. [Compose](../../docs/compose.md#optional-services) does not provision these roles.

Have a database administrator install PostGIS first. In a new database with roles named `openlr_build` and `openlr_read`, run the following as a role authorized to create the schema and set the builder's default privileges.

```sql
CREATE SCHEMA openlr AUTHORIZATION openlr_build;
GRANT USAGE ON SCHEMA openlr TO openlr_read;
ALTER DEFAULT PRIVILEGES FOR ROLE openlr_build IN SCHEMA openlr
  GRANT SELECT ON TABLES TO openlr_read;
```

Default privileges cover future tables. If the graph already exists, grant `SELECT` on `openlr.osm_nodes` and `openlr.osm_lines` to the reader too. Without a precreated schema the builder needs `CREATE` on the database.

Both roles need access to PostGIS types and functions. If PostGIS is in `extensions`, as in OpenMapX, grant `USAGE` on that schema and set each role's search path for the graph database. Replace `graph_db` with the database name.

```sql
GRANT USAGE ON SCHEMA extensions TO openlr_build, openlr_read;
ALTER ROLE openlr_build IN DATABASE graph_db SET search_path = openlr, extensions;
ALTER ROLE openlr_read IN DATABASE graph_db SET search_path = openlr, extensions;
```

## Building the graph

**Every import drops and recreates both graph tables.** Check the target database before running the loader. Never load the tiny fixture into a database serving real matches. Keep the original extract and the loader version so you can rebuild after a restore.

In the activated environment, set `OPENLR_BUILD_URL` and `OPENLR_READ_URL` privately to the two connection strings for the disposable database. Use the build account only for the import.

```sh
DATABASE_URL="${OPENLR_BUILD_URL:?set the disposable builder URL}" \
  python -m scripts.build_graph --pbf tests/fixtures/tiny_roads.osm
```

Expect `loaded 5 nodes, 5 edges into PostGIS`. The loader accepts OSM XML or PBF. Its `--database-url` option overrides `DATABASE_URL`, but command arguments can expose passwords in process listings.

For a real graph, choose an extract covering the references. The following example downloads the [Netherlands from Geofabrik](https://download.geofabrik.de/europe/netherlands.html). Check the current download size and available memory first. The [loader](scripts/build_graph.py) holds the nodes and edges in memory before writing them. The file at the latest URL changes over time. Preserve [OpenStreetMap contributor credit and the ODbL notice](https://www.openstreetmap.org/copyright) and review [redistribution requirements](../../docs/licensing.md) before sharing derived data.

```sh
curl -fL -o netherlands-latest.osm.pbf \
  https://download.geofabrik.de/europe/netherlands-latest.osm.pbf &&
  DATABASE_URL="${OPENLR_BUILD_URL:?check the target builder URL}" \
    python -m scripts.build_graph --pbf netherlands-latest.osm.pbf
```

The builder creates one directed edge per consecutive pair of usable way nodes and adds a reverse edge for two-way roads. It reverses `oneway=-1` ways and treats roundabouts as one-way. [The classifier](app/frc_fow.py) maps road importance to Functional Road Class (FRC) and physical type to Form of Way (FOW). It excludes paths, footways and other listed highway types. Both graph tables use geography indexes for proximity searches in metres.

## Start and check the service

Use the reader account. The service defaults to `HOST=0.0.0.0`, `PORT=4200` and `LOG_LEVEL=info`. It has no application authentication. Bind to loopback for local use and keep deployed instances on a private network. The contributions API also defaults to port 4200, so this example uses 4210.

```sh
DATABASE_URL="${OPENLR_READ_URL:?set the reader URL}" HOST=127.0.0.1 PORT=4210 python -m app
```

From another terminal, run the following against the **tiny fixture**. For a regional extract use a reference inside that region.

```sh
curl -fsS http://127.0.0.1:4210/health
curl -sS -i http://127.0.0.1:4210/resolve \
  -H 'Content-Type: application/json' --data-binary @- <<'JSON'
{
  "location": {
    "type": "line",
    "points": [
      {"sequenceNumber":1,"longitude":8,"latitude":50,"frc":3,"fow":3,"lfrcnp":3,"bearing":90,"distanceToNext":387,"isLast":false},
      {"sequenceNumber":2,"longitude":8.0054,"latitude":50,"frc":3,"fow":3,"lfrcnp":7,"bearing":270,"distanceToNext":0,"isLast":true}
    ]
  }
}
JSON
```

`GET /health` returns `{"status":"ok"}` even with no database configured. The first valid match request opens the connection pool. Expect HTTP 200 and a GeoJSON `LineString` from approximately `[8, 50]` to `[8.0054, 50]`. If health succeeds but matching fails, check `DATABASE_URL`, both table grants, the PostGIS search path and the loaded area.

## Docker

For [Docker Compose](../../docs/compose.md#optional-services), enable the `openlr` profile, set `OPENCONDITIONS_OPENLR_DATABASE_URL` to the reader URL in the private `.env` and set `OPENLR_RESOLVER_URL=http://openlr-resolver:4200` in `ingest.env`. The container reads the database secret into `DATABASE_URL`. Its health check only tests HTTP.

To run a local image against a database reachable from the container, use the service directory as the build context. Inside the container, `localhost` refers to that container.

```sh
docker build -t openlr-resolver:local .
DATABASE_URL="${OPENLR_READ_URL:?set the reader URL}" \
  docker run --rm -e DATABASE_URL -p 127.0.0.1:4210:4200 openlr-resolver:local
```

## Wire contract

`POST /resolve` accepts exactly one of `location` as above or `openlr` containing a base64 OpenLR binary line. The [request model](app/models.py) requires at least two reference points for a decoded line. Bearings use degrees. The last bearing points back along the line. Distances and optional `positiveOffset` and `negativeOffset` use metres. Each offset defaults to zero. The first and last point pairs supply their respective reference distances. The matcher applies the resulting fractions to those portions of the matched route.

The service uses [openlr](https://github.com/tomtom-international/openlr-python) for decoding and [openlr-dereferencer](https://github.com/tomtom-international/openlr-dereferencer-python) for matching. A successful response includes `geometry` and `confidence` from 0 to 1, the mean of the best candidate scores per reference point. Ingest uses the geometry alone.

| Response | Check |
| --- | --- |
| 400 | Supply exactly one field. Check that the binary decodes as a line. |
| 422 | Check the JSON shape, required point fields, finite numbers and FRC/FOW values from 0 to 7. |
| 404 with `detail.error: "no_match"` | Check coverage, road direction, distances and offsets. A path reduced to one point also fails. |

## Connect ingest

Set `OPENLR_RESOLVER_URL` on the ingest process that polls the feed and restart it. For processes on the same host as the local example, use `http://127.0.0.1:4210`. The [client](../../packages/openlr/src/client.ts) appends `/resolve`. It defaults to a ten-second total deadline and a 1 MiB response limit. Direct callers can override both and pass an `AbortSignal`.

[Ingest](../ingest/src/pipeline/resolve.ts) sends only situation drafts with `location.openlr` and no geometry. The feed schema accepts `openlrResolver` but that field does not enable matching. A placed draft gets `geometryOrigin: "openlr_decoded"`. After replacing the graph, restart ingest to clear its in-memory cache of up to 2,000 successful matches.

With no client, an invalid line or a 404, ingest counts the situation as unplaceable. The client treats **any** 404 as a miss, so verify the URL if every reference fails. Transport failures, other HTTP errors and invalid response geometry fail the poll and preserve the previous publication. Check [feed status](../../docs/feeds.md#check-the-result) and the ingest log.

## Dependency inputs and hash locks

Keep [pyproject.toml](pyproject.toml) in sync with the direct pins. [requirements.in](requirements.in) owns runtime dependencies. [requirements-build.in](requirements-build.in) pins tools for building `openlr` from source. [requirements-dev.in](requirements-dev.in) includes the runtime lock and adds test, lint and audit tools.

Regenerate the corresponding `.txt` locks with Python 3.15, pip-tools 7.7.0 and pip 26.3.1. The wrapper checks versions, compiles build, runtime and development locks in order, and retains compatible existing resolutions.

```sh
uv tool run --from pip-tools==7.7.0 --with pip==26.3.1 --python 3.15 python -m scripts.lock_dependencies
python scripts/check_dependencies.py
```

Review the diff. The offline check compares direct pins, extras, SHA-256 entries and runtime versions in the development lock. Verify clean installs separately. Repeat the [installation](#development) in fresh environments for `requirements.txt` and `requirements-dev.txt`, changing only the final lockfile argument. Run `python -m pip check` in each. Use the development environment for lint, type checking, tests and the [production audits](../../CONTRIBUTING.md#additional-checks), including the complete build lock.

```sh
python -m pip_audit --strict --require-hashes --disable-pip -r requirements-build.txt
```

Only the build tools require wheels. The runtime lock includes the source distribution of `openlr`. Disabling pip's cache and build isolation forces a fresh build with the installed tools. Hashes verify downloaded distributions. They cannot establish reproducibility of compiled code. The [Alpine image](Dockerfile) also compiles `osmium` with native dependencies and its own isolated build tools. Check that build through [container qualification](../../docs/container-qualification.md).
