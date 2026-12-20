"""Container runtime smoke probes, migration seeding, and instance/key seals."""

from __future__ import annotations

import hashlib
import re
import time
import uuid

from .common import (
    IMAGES,
    PLATFORM,
    POSTGIS,
    QUALIFICATION_INSTANCE_ID,
    absent,
    command,
    decode,
    fail,
    remove_owned,
    write_json,
)

OPENLR_SMOKE = """import math,json,urllib.request,urllib.error,os
import osmium,shapely,psycopg
from scripts.build_graph import build_graph,load_into_postgis
from openlr import Coordinates,FRC,FOW,LocationReferencePoint,LineLocationReference,binary_encode
from openlr_dereferencer.maps.wgs84 import bearing,distance
graph=build_graph('/fixture.osm');counts=load_into_postgis(graph,os.environ['DATABASE_URL'])
assert counts==(5,5),counts
a=(8.,50.);b=(8.0027,50.);c=(8.0054,50.)
d=distance(Coordinates(*a),Coordinates(*b))+distance(Coordinates(*b),Coordinates(*c))
f=LocationReferencePoint(*a,FRC.FRC3,FOW.SINGLE_CARRIAGEWAY,round(math.degrees(bearing(Coordinates(*a),Coordinates(*b)))%360),FRC.FRC3,round(d))
l=LocationReferencePoint(*c,FRC.FRC3,FOW.SINGLE_CARRIAGEWAY,round(math.degrees(bearing(Coordinates(*c),Coordinates(*b)))%360),FRC.FRC7,0)
url='http://127.0.0.1:4200/resolve'
r=urllib.request.Request(url,json.dumps({'openlr':binary_encode(LineLocationReference([f,l],0.,0.))}).encode(),{'Content-Type':'application/json'})
x=json.load(urllib.request.urlopen(r,timeout=20))
assert x['geometry']['type']=='LineString' and x['confidence']>0.5,x
assert abs(x['geometry']['coordinates'][0][0]-8.)<.001 and \
abs(x['geometry']['coordinates'][-1][0]-8.0054)<.001,x
try:
 urllib.request.urlopen(urllib.request.Request(url,b'{"openlr":"***"}',{'Content-Type':'application/json'}),timeout=10)
 raise AssertionError('invalid reference accepted')
except urllib.error.HTTPError as error:
 assert error.code==400,error.code
print(json.dumps({'graphCounts':counts,'match':x,'invalidReferenceStatus':400,'geos':shapely.geos_version_string,'libpq':psycopg.pq.version()}))
"""


# The ingest service's key check, sealed with only what the contributions-api
# image ships (its core code is bundled, not importable). It is a second copy
# of the sealed format: AES-256-GCM, a 12-byte IV, a 16-byte tag and the
# place as additional data. The service verifies the row with its own code at
# start, so a copy that drifts leaves it unhealthy and fails qualification.
SEAL_SECRETS_KEY_CHECK = """
import { createCipheriv, randomBytes } from "node:crypto";
import postgres from "postgres";
const key = Buffer.from(process.env.OPENCONDITIONS_SECRETS_KEY, "hex");
if (key.length !== 32) throw new Error("the secrets key is not 32 bytes");
const iv = randomBytes(12);
const cipher = createCipheriv("aes-256-gcm", key, iv, { authTagLength: 16 });
cipher.setAAD(Buffer.from(JSON.stringify(["conditions", "secrets_key_check", "value", "1"]), "utf8"));
const ciphertext = Buffer.concat([
  cipher.update("openconditions secrets key check", "utf8"),
  cipher.final(),
]);
const tag = cipher.getAuthTag();
const sql = postgres(process.env.DATABASE_URL, { max: 1 });
try {
  await sql`
    INSERT INTO conditions.secrets_key_check (id, value_ciphertext, value_iv, value_tag)
    VALUES (1, ${ciphertext}, ${iv}, ${tag})
    ON CONFLICT (id) DO NOTHING`;
} finally {
  await sql.end();
}
"""

# The ingest service's instance id seal, as sealInstanceId writes it: one row,
# written once, then read back and compared, so a service started next with
# the same id finds it and one with another id is refused.
SEAL_INSTANCE_ID = """
import postgres from "postgres";
const id = process.env.OPENCONDITIONS_INSTANCE_ID;
const sql = postgres(process.env.DATABASE_URL, { max: 1 });
try {
  await sql`
    INSERT INTO conditions.instance_identity (id, instance_id) VALUES (1, ${id})
    ON CONFLICT (id) DO NOTHING`;
  const [row] = await sql`SELECT instance_id FROM conditions.instance_identity WHERE id = 1`;
  if (row?.instance_id !== id) throw new Error("the sealed instance id differs");
} finally {
  await sql.end();
}
"""


def ingest_migration_script(source):
    """The source's migrations, recorded in conditions.__drizzle_migrations as the
    ingest service's migrator records them (the file's SHA-256 and its journal `when`).
    The contributions and federation services apply no migrations: they wait at boot
    until that history reaches their build's latest journal entry."""
    folder = source / "packages/core/drizzle"
    journal = decode((folder / "meta/_journal.json").read_bytes())
    parts = [
        "CREATE EXTENSION IF NOT EXISTS postgis;",
        "CREATE SCHEMA IF NOT EXISTS conditions;",
        (
            "CREATE TABLE IF NOT EXISTS conditions.__drizzle_migrations "
            "(id SERIAL PRIMARY KEY, hash text NOT NULL, created_at bigint);"
        ),
    ]
    for entry in journal["entries"]:
        tag, when = entry["tag"], entry["when"]
        if not re.fullmatch(r"[0-9]{4}_[a-z0-9_]+", tag) or type(when) is not int:
            fail("unexpected migrations journal entry")
        body = (folder / f"{tag}.sql").read_bytes().decode("utf-8")
        # drizzle runs each breakpoint chunk as its own query, so a chunk may
        # end without a semicolon; psql reads one script, which needs it.
        for chunk in body.split("--> statement-breakpoint"):
            statement = chunk.strip()
            if statement:
                parts.append(statement if statement.endswith(";") else f"{statement}\n;")
        parts.append(
            "INSERT INTO conditions.__drizzle_migrations (hash, created_at) "
            f"VALUES ('{hashlib.sha256(body.encode()).hexdigest()}', {when});"
        )
    return "\n".join(parts) + "\n"


def runtime_smoke(image, identity, source, output, *, exercise=None):
    label = uuid.uuid4().hex
    network, db, app = [f"oc-image-{label}{suffix}" for suffix in ("", "-db", "-app")]
    resources = [("network", network), ("container", db), ("container", app)]
    possible = {
        identity["platformManifestDigest"],
        identity["configDigest"],
        f"sha256:{identity['ociIndexContentSha256']}",
    }
    confirmed_absent = set()
    for value in sorted(possible):
        inspection = command(["docker", "image", "inspect", value], check=False)
        if inspection.returncode == 0:
            continue
        if not absent(inspection, "image", value):
            fail("cannot confirm image presence; refusing to load or claim ownership")
        confirmed_absent.add(value)
    loaded = None
    record = {"identity": identity, "passed": False, "cleanup": [], "checks": {}}
    try:
        with (output / "load.log").open("w") as log:
            command(
                ["docker", "load", "--input", str(output / "image.oci.tar")],
                log=log,
                timeout=180,
            )
        ids = re.findall(
            r"Loaded image ID: (sha256:[0-9a-f]{64})", (output / "load.log").read_text()
        )
        if len(ids) != 1 or ids[0] not in possible:
            fail("Docker load returned an unbound image identity")
        loaded = ids[0]
        details = decode(command(["docker", "image", "inspect", loaded]).stdout)[0]
        if (
            details.get("Architecture") != "amd64"
            or details.get("Os") != "linux"
            or details.get("RootFS", {}).get("Layers") != identity["diffIds"]
        ):
            fail("loaded runtime filesystem/platform does not match OCI config")
        if (
            details.get("Id") != identity["configDigest"]
            and details.get("Descriptor", {}).get("digest") not in possible
        ):
            fail("Docker runtime identity is not bound to OCI data")
        if details.get("Config", {}).get("User") in (None, "", "root", "0", "0:0"):
            fail("service runtime unexpectedly runs as root")
        record["dockerRuntimeImageId"] = details["Id"]
        command(
            [
                "docker",
                "network",
                "create",
                "--internal",
                "--label",
                f"openconditions.qualification={label}",
                network,
            ]
        )
        command(
            [
                "docker",
                "run",
                "-d",
                "--name",
                db,
                "--label",
                f"openconditions.qualification={label}",
                "--network",
                network,
                "--platform",
                PLATFORM,
                "-e",
                "POSTGRES_USER=fixture",
                "-e",
                "POSTGRES_PASSWORD=fixture",
                "-e",
                "POSTGRES_DB=fixture",
                POSTGIS,
            ]
        )
        psql = [
            "docker",
            "exec",
            "-e",
            "PGPASSWORD=fixture",
            db,
            "psql",
            "-h",
            "127.0.0.1",
            "-U",
            "fixture",
            "-d",
            "fixture",
        ]
        sql = [*psql, "-Atqc"]
        deadline = time.monotonic() + 120
        while command([*sql, "select 1"], check=False).returncode:
            if time.monotonic() > deadline:
                fail("owned PostGIS database did not become ready")
            time.sleep(1)
        physical = command(
            [*sql, "select current_setting('server_version_num'),postgis_lib_version()"]
        ).stdout.strip()
        if not re.fullmatch(r"16[0-9]{4}\|3\.[0-9.]+", physical):
            fail("unexpected physical PostGIS version")
        record["physicalPostGIS"] = physical
        if image in ("contributions-api", "federation"):
            command(
                [
                    *psql[:2],
                    "-i",
                    *psql[2:],
                    "-v",
                    "ON_ERROR_STOP=1",
                    "--single-transaction",
                    "-q",
                    "-f",
                    "-",
                ],
                stdin=ingest_migration_script(source),
            )
        env = {
            "DATABASE_URL": f"postgresql://fixture:fixture@{db}:5432/fixture",
            "HOST": "0.0.0.0",
            "OPENCONDITIONS_CROSS_VALIDATE_SWEEP": "off",
            "OPENCONDITIONS_INGEST_FEEDS_EXCLUDE": "*",
            "OPENCONDITIONS_FEEDS_REMOTE_ENABLED": "false",
            "OPENCONDITIONS_GRANT_SECRET": uuid.uuid4().hex + uuid.uuid4().hex,
            "OPENCONDITIONS_REVIEWER_TOKEN": uuid.uuid4().hex + uuid.uuid4().hex,
            "OPENCONDITIONS_SECRETS_KEY": uuid.uuid4().hex + uuid.uuid4().hex,
            "OPENCONDITIONS_INSTANCE_ID": QUALIFICATION_INSTANCE_ID,
        }

        def seal(script, *names):
            """Run a seal the ingest service writes after migrating, inside the
            image, with the named variables of the service's environment."""
            passed = []
            for name in ("DATABASE_URL", *names):
                passed += ["-e", f"{name}={env[name]}"]
            command(
                [
                    "docker",
                    "run",
                    "--rm",
                    "--label",
                    f"openconditions.qualification={label}",
                    "--network",
                    network,
                    "--platform",
                    PLATFORM,
                    *passed,
                    "--entrypoint",
                    "node",
                    loaded,
                    "--input-type=module",
                    "-e",
                    script,
                ]
            )

        if image in ("contributions-api", "federation"):
            # These services wait at start for what the ingest service seals
            # after migrating, and refuse to start with another value; seal it
            # as ingest does before the service starts.
            seal(SEAL_INSTANCE_ID, "OPENCONDITIONS_INSTANCE_ID")
        if image == "contributions-api":
            seal(SEAL_SECRETS_KEY_CHECK, "OPENCONDITIONS_SECRETS_KEY")
        args = [
            "docker",
            "run",
            "-d",
            "--name",
            app,
            "--label",
            f"openconditions.qualification={label}",
            "--network",
            network,
            "--platform",
            PLATFORM,
            "--health-interval",
            "2s",
            "--health-start-period",
            "0s",
        ]
        for key, value in env.items():
            args += ["-e", f"{key}={value}"]
        if image in ("ingest", "openlr-resolver"):
            fixture_path = source / "services/openlr-resolver/tests/fixtures/tiny_roads.osm"
            args += [
                "--mount",
                f"type=bind,src={fixture_path},dst=/fixture.osm,readonly",
            ]
        command([*args, loaded])
        deadline = time.monotonic() + 180
        while True:
            state = decode(command(["docker", "container", "inspect", app]).stdout)[0]["State"]
            if not state["Running"]:
                fail("service exited before health qualification")
            if state.get("Health", {}).get("Status") == "healthy":
                break
            if time.monotonic() > deadline:
                fail("image's actual healthcheck did not become healthy")
            time.sleep(1)
        record["health"] = "healthy"
        if image == "openlr-resolver":
            record["checks"]["openlrGraphHttpNative"] = decode(
                command(["docker", "exec", app, "python", "-c", OPENLR_SMOKE]).stdout
            )
        else:
            port = IMAGES[image][1]
            code = (
                f"const r=await fetch('http://127.0.0.1:{port}/status');"
                f"const x=await r.json();"
                f"if(r.status!==200||x.status!=='ok')throw Error('bad status');"
                f"const k=await crypto.subtle.generateKey("
                f"{{name:'ECDSA',namedCurve:'P-384'}},true,['sign','verify']);"
                f"const b=new TextEncoder().encode('fixture');"
                f"const s=await crypto.subtle.sign("
                f"{{name:'ECDSA',hash:'SHA-384'}},k.privateKey,b);"
                f"if(!await crypto.subtle.verify("
                f"{{name:'ECDSA',hash:'SHA-384'}},k.publicKey,s,b))"
                f"throw Error('native crypto');"
                f"console.log(JSON.stringify(x));"
            )
            record["checks"]["httpNativeCrypto"] = decode(
                command(
                    ["docker", "exec", app, "node", "--input-type=module", "-e", code]
                ).stdout
            )
            tables = int(
                command(
                    [
                        *sql,
                        (
                            "select count(*) from information_schema.tables "
                            "where table_schema='conditions'"
                        ),
                    ]
                ).stdout.strip()
            )
            if tables < 10:
                fail("migrations were not applied")
            record["checks"]["migratedTables"] = tables
            # The ingest service seals its own id at start; the others started
            # only because the id they were given matched the sealed one.
            sealed = command(
                [*sql, "select instance_id from conditions.instance_identity where id = 1"]
            ).stdout.strip()
            if sealed != QUALIFICATION_INSTANCE_ID:
                fail("the instance id was not sealed as the service requires")
            record["checks"]["sealedInstanceId"] = sealed
            if image == "ingest":
                record["checks"]["osmiumVersion"] = command(
                    ["docker", "exec", app, "osmium", "--version"]
                ).stdout
                info = decode(
                    command(
                        [
                            "docker",
                            "exec",
                            app,
                            "osmium",
                            "fileinfo",
                            "-e",
                            "-j",
                            "/fixture.osm",
                        ]
                    ).stdout
                )
                if info.get("data", {}).get("count", {}).get("nodes", 0) < 5:
                    fail("osmium did not parse the fixture")
                record["checks"]["osmiumFileInfo"] = info
                code = (
                    "import fs from 'node:fs';import {Impit} from 'impit';"
                    "if(!fs.readFileSync('dist/feeds/credentials.jsonc').length||"
                    "!fs.readFileSync('dist/drizzle/meta/_journal.json').length)"
                    "throw Error('missing bundled inputs');"
                    f"const r=await new Impit({{browser:'chrome'}}).fetch("
                    f"'http://127.0.0.1:{port}/status');"
                    "if(r.status!==200)throw Error('native impit');"
                )
                command(["docker", "exec", app, "node", "--input-type=module", "-e", code])
                record["checks"]["bundledFeedsMigrationsImpit"] = True
        if exercise is not None:
            exercise(app, db, sql, record)
        record["passed"] = True
    finally:
        for kind, name in reversed(resources):
            if kind == "container":
                found = command(["docker", kind, "inspect", name], check=False)
                if (
                    found.returncode == 0
                    and decode(found.stdout)[0]
                    .get("Config", {})
                    .get("Labels", {})
                    .get("openconditions.qualification")
                    == label
                ):
                    logs = command(["docker", "logs", name], check=False)
                    (output / f"{kind}-{name[-3:]}.log").write_text(
                        (logs.stdout or "") + (logs.stderr or "")
                    )
            record["cleanup"].append(remove_owned(kind, name, label))
        if loaded in confirmed_absent:
            removed = command(["docker", "image", "rm", loaded], check=False)
            missing = command(["docker", "image", "inspect", loaded], check=False)
            record["loadedImageCleanup"] = {
                "owned": True,
                "removalExit": removed.returncode,
                "absent": absent(missing, "image", loaded),
            }
        else:
            record["loadedImageCleanup"] = {"owned": False}
        write_json(output / "runtime.json", record)
    if not all(c["absent"] and c["removalExit"] == 0 for c in record["cleanup"]) or (
        record["loadedImageCleanup"]["owned"] and not record["loadedImageCleanup"]["absent"]
    ):
        fail("owned runtime cleanup could not be confirmed")
