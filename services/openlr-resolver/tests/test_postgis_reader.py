# Copyright the OpenConditions authors.
# SPDX-License-Identifier: Apache-2.0

"""Integration test for the PostGIS-backed map reader.

Spins up a real PostGIS container, builds the graph from the tiny OSM fixture
via ``scripts/build_graph.py``, then map-matches a known reference through
``PostgisMapReader``. This proves the database reader is wired correctly end to
end, not just the in-memory one. Docker is optional locally and required in CI.
"""

from __future__ import annotations

import math
from pathlib import Path

import pytest
from openlr import FOW, FRC, Coordinates, LineLocationReference, LocationReferencePoint
from openlr_dereferencer import Config
from openlr_dereferencer.maps.wgs84 import bearing as wgs_bearing
from openlr_dereferencer.maps.wgs84 import distance

from app.matcher import NoMatchError, match

FIXTURE = Path(__file__).parent / "fixtures" / "tiny_roads.osm"

# The image that OpenMapX installs, as in packages/test-database/src/profile.ts.
POSTGIS_IMAGE = (
    "ghcr.io/baosystems/postgis:19-3.7@sha256:"
    "3b2dd2f3245f62658591f8e8ca18fc39c3c4d0421d2b48cdcb3dc545a284e731"
)

# Matches the secondary road A-B-C in tiny_roads.osm.
NODE_A = (8.0000, 50.0000)
NODE_B = (8.0027, 50.0000)
NODE_C = (8.0054, 50.0000)


def _bearing_deg(a, b) -> float:
    return math.degrees(wgs_bearing(Coordinates(*a), Coordinates(*b))) % 360


@pytest.fixture(scope="module")
def pg_url(postgis_required):
    unavailable = pytest.fail if postgis_required else pytest.skip
    context = "OPENLR_POSTGIS_TESTS=required" if postgis_required else "optional PostGIS tests"
    try:
        import docker
        from testcontainers.community.postgres import PostgresContainer
    except ImportError as error:
        unavailable(f"{context}: install the locked requirements-dev.txt dependencies: {error}")

    client = None
    try:
        client = docker.from_env()
        client.ping()
    except Exception as error:
        unavailable(f"{context}: Docker is unavailable; start a disposable-capable daemon: {error}")
    finally:
        if client is not None:
            client.close()

    # Import the database dependencies before a container starts, so a missing one fails
    # without starting it.
    import psycopg_pool  # noqa: F401

    import app.maps.postgis  # noqa: F401

    with PostgresContainer(POSTGIS_IMAGE, driver=None) as pg:
        yield pg.get_connection_url()


@pytest.fixture(scope="module")
def pg_reader(pg_url, record_testsuite_property):
    from psycopg_pool import ConnectionPool

    from app.maps.postgis import PostgisMapReader
    from scripts.build_graph import build_graph, load_into_postgis

    graph = build_graph(str(FIXTURE))
    nodes, edges = load_into_postgis(graph, pg_url)
    assert nodes > 0 and edges > 0

    pool = ConnectionPool(pg_url, min_size=1, max_size=3, open=True)
    try:
        with pool.connection() as conn:
            version_row = conn.execute("SHOW server_version_num").fetchone()
            assert version_row is not None
            version = int(version_row[0])
            assert version // 10000 == 19, f"Expected PostgreSQL 19, got {version}"
            record_testsuite_property("postgis_server_version_num", version)
            postgis_row = conn.execute("SELECT PostGIS_Version()").fetchone()
            assert postgis_row is not None
            record_testsuite_property("postgis_version", postgis_row[0])
        yield PostgisMapReader(pool)
    finally:
        pool.close()


def test_graph_builds_and_reads_with_only_the_documented_rights(pg_url) -> None:
    # A database laid out as under OpenMapX: PostGIS in `extensions`, an operator-created
    # `openlr` schema owned by the build role, which holds no CREATE on the database, and
    # a read role with USAGE on the schema and SELECT through default privileges.
    import psycopg
    from psycopg.conninfo import make_conninfo
    from psycopg_pool import ConnectionPool

    from app.maps.postgis import PostgisMapReader
    from scripts.build_graph import build_graph, load_into_postgis

    database = "openlr_rights"
    with psycopg.connect(pg_url, autocommit=True) as conn:
        conn.execute(f"CREATE DATABASE {database} TEMPLATE template0")
        conn.execute("CREATE ROLE openlr_build LOGIN PASSWORD 'openlr_build'")
        conn.execute("CREATE ROLE openlr_read LOGIN PASSWORD 'openlr_read'")
    admin_url = make_conninfo(pg_url, dbname=database)
    with psycopg.connect(admin_url, autocommit=True) as conn:
        conn.execute("CREATE SCHEMA extensions")
        conn.execute("GRANT USAGE ON SCHEMA extensions TO PUBLIC")
        conn.execute("CREATE EXTENSION postgis SCHEMA extensions")
        for role in ("openlr_build", "openlr_read"):
            conn.execute(
                f"ALTER ROLE {role} IN DATABASE {database} SET search_path = openlr, extensions"
            )
        conn.execute("CREATE SCHEMA openlr AUTHORIZATION openlr_build")
        conn.execute("GRANT USAGE ON SCHEMA openlr TO openlr_read")
        conn.execute(
            "ALTER DEFAULT PRIVILEGES FOR ROLE openlr_build IN SCHEMA openlr "
            "GRANT SELECT ON TABLES TO openlr_read"
        )
        assert conn.execute(
            f"SELECT has_database_privilege('openlr_build', '{database}', 'CREATE')"
        ).fetchone() == (False,)

    build_url = make_conninfo(admin_url, user="openlr_build", password="openlr_build")
    read_url = make_conninfo(admin_url, user="openlr_read", password="openlr_read")
    graph = build_graph(str(FIXTURE))
    # A rebuild drops and creates the tables again; the reader keeps its access.
    for _ in range(2):
        assert load_into_postgis(graph, build_url) == (5, 5)

    with psycopg.connect(admin_url) as conn:
        assert conn.execute("SELECT to_regnamespace('conditions')").fetchone() == (None,)
        owners = conn.execute(
            "SELECT tablename, tableowner FROM pg_tables WHERE schemaname = 'openlr' ORDER BY 1"
        ).fetchall()
        assert owners == [("osm_lines", "openlr_build"), ("osm_nodes", "openlr_build")]

    pool = ConnectionPool(read_url, min_size=1, max_size=1, open=True)
    try:
        reader = PostgisMapReader(pool)
        assert reader.get_linecount() == 5
        assert reader.get_nodecount() == 5
        (node,) = reader.find_nodes_close_to(Coordinates(*NODE_A), 50)
        assert (node.coordinates.lon, node.coordinates.lat) == pytest.approx(NODE_A)
        with pool.connection() as conn:
            with pytest.raises(psycopg.errors.InsufficientPrivilege):
                conn.execute("DELETE FROM openlr.osm_lines")
    finally:
        pool.close()


def test_postgis_reader_loads_graph(pg_reader) -> None:
    # The fixture's secondary road is bidirectional (4 directed edges) plus the
    # one-way residential street (1 edge) = 5 lines; 5 referenced nodes.
    assert pg_reader.get_linecount() == 5
    assert pg_reader.get_nodecount() == 5


def test_postgis_reader_matches_known_road(pg_reader) -> None:
    dnp = distance(Coordinates(*NODE_A), Coordinates(*NODE_B)) + distance(
        Coordinates(*NODE_B), Coordinates(*NODE_C)
    )
    first = LocationReferencePoint(
        *NODE_A, FRC.FRC3, FOW.SINGLE_CARRIAGEWAY, _bearing_deg(NODE_A, NODE_B),
        FRC.FRC3, round(dnp),
    )
    last = LocationReferencePoint(
        *NODE_C, FRC.FRC3, FOW.SINGLE_CARRIAGEWAY, _bearing_deg(NODE_C, NODE_B),
        FRC.FRC7, 0,
    )
    reference = LineLocationReference([first, last], 0.0, 0.0)

    result = match(reference, pg_reader, config=Config(search_radius=100))

    coords = result.geometry["coordinates"]
    assert coords[0][0] == pytest.approx(NODE_A[0], abs=1e-3)
    assert coords[-1][0] == pytest.approx(NODE_C[0], abs=1e-3)
    assert result.confidence > 0.5


def test_postgis_reader_rejects_far_reference(pg_reader) -> None:
    a = (0.0, 0.0)
    b = (0.01, 0.0)
    dnp = distance(Coordinates(*a), Coordinates(*b))
    first = LocationReferencePoint(
        *a, FRC.FRC3, FOW.SINGLE_CARRIAGEWAY, _bearing_deg(a, b), FRC.FRC3, round(dnp)
    )
    last = LocationReferencePoint(
        *b, FRC.FRC3, FOW.SINGLE_CARRIAGEWAY, _bearing_deg(b, a), FRC.FRC7, 0
    )
    reference = LineLocationReference([first, last], 0.0, 0.0)

    with pytest.raises(NoMatchError):
        match(reference, pg_reader, config=Config(search_radius=100))


def test_proximity_uses_geography_indexes_without_changing_results(pg_reader, monkeypatch) -> None:
    # A nontrivial graph lets the planner choose the access path naturally.
    # Roll back the synthetic rows so the shared known-road fixture stays intact.
    with pg_reader._pool.connection() as conn:
        with conn.transaction(force_rollback=True):
            conn.execute("""
                INSERT INTO openlr.osm_nodes
                SELECT 100000+i, ST_SetSRID(ST_MakePoint(
                    8+(i%200)*0.001, 50+(i/200)*0.001),4326)
                FROM generate_series(1,20000) i
            """)
            conn.execute("""
                INSERT INTO openlr.osm_lines
                    (line_id,way_id,start_node,end_node,frc,fow,oneway,geom)
                SELECT node_id,1,node_id,node_id+1,3,3,true,
                    ST_MakeLine(geom,ST_Translate(geom,0.0005,0))
                FROM openlr.osm_nodes WHERE node_id > 100000
            """)

            # Use this transaction so the real reader queries see the synthetic graph.
            statements = []

            def query_in_transaction(sql, params=()):
                statements.append((sql, params))
                return conn.execute(sql, params).fetchall()

            monkeypatch.setattr(pg_reader, "query", query_in_transaction)
            for table, ident, find in [
                ("osm_nodes", "node_id", pg_reader.find_nodes_close_to),
                ("osm_lines", "line_id", pg_reader.find_lines_close_to),
            ]:
                conn.execute(f"ANALYZE openlr.{table}")
                query = (
                    f"SELECT {ident} FROM openlr.{table} WHERE "
                    "ST_DWithin(geom::geography, "
                    "ST_SetSRID(ST_MakePoint(8.1,50.05),4326)::geography,100)"
                )
                statements.clear()
                found = {(getattr(item, ident),) for item in find(Coordinates(8.1, 50.05), 100)}
                [(sql, params)] = statements
                assert params == (8.1, 50.05, 100)

                def indexes(node):
                    yield node.get("Index Name")
                    for child in node.get("Plans", []):
                        yield from indexes(child)

                for statement, bindings in [(query, ()), (sql, params)]:
                    plan = conn.execute("EXPLAIN (FORMAT JSON) " + statement, bindings).fetchone()[0][0]
                    assert f"{table}_geography_idx" in set(indexes(plan["Plan"]))
                # Keep the independent literal query as an oracle for bindings and results.
                assert found
                assert found == set(conn.execute(query).fetchall())
                conn.execute("SET LOCAL enable_indexscan = off")
                conn.execute("SET LOCAL enable_bitmapscan = off")
                assert set(conn.execute(query).fetchall()) == found
                assert set(conn.execute(sql, params).fetchall()) == found
                conn.execute("SET LOCAL enable_indexscan = on")
                conn.execute("SET LOCAL enable_bitmapscan = on")
