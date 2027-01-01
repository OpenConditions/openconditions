#!/usr/bin/env python3
"""Exercise the standalone deployment on a private network with disposable databases."""

from __future__ import annotations

import argparse
import json
import os
import re
import secrets
import subprocess
import sys
import tempfile
import uuid
from pathlib import Path

COMPOSE = Path(__file__).resolve().parent.parent / "deploy/compose"
INSTANCE_ID = "smoke.example.org"
MARKER = "smoke-marker"
# Reviewed on a network without egress: its polls fail and reach nobody.
REVIEWED_FEED = "fi-digitraffic-events"
ADMIN = "OPENCONDITIONS_ADMIN_DATABASE_URL"


def docker(*args, check=True, cwd=None, timeout=300):
    # Shell variables override even an explicit Compose --env-file. Pass only
    # what the local Docker CLI needs, never application or Compose settings.
    env = {k: os.environ[k] for k in ("PATH", "HOME") if k in os.environ}
    if os.getenv("DOCKER_HOST", "").startswith("unix://"):
        env["DOCKER_HOST"] = os.environ["DOCKER_HOST"]
    result = subprocess.run(
        ["docker", *args],
        cwd=cwd,
        env=env,
        capture_output=True,
        text=True,
        timeout=timeout,
        check=False,
    )
    if check and result.returncode:
        sys.exit(f"docker {' '.join(args[:3])} failed:\n{result.stderr}")
    return result


def load(archive):
    output = docker("load", "--input", str(archive)).stdout
    match = re.search(r"Loaded image(?: ID)?: (\S+)", output)
    if not match:
        sys.exit("docker load named no image")
    return match[1]


class Deployment:
    """One Compose project of its own, in a directory of its own."""

    def __init__(self, directory, image, host, password):
        self.project = f"oc-smoke-{uuid.uuid4().hex[:12]}"
        self.directory = directory
        self.bundled = host == "postgis"
        self.settings = {
            "OPENCONDITIONS_INSTANCE_ID": INSTANCE_ID,
            "OPENCONDITIONS_SECRETS_KEY": secrets.token_hex(32),
            "OPENCONDITIONS_INGEST_DATABASE_URL": (
                f"postgres://openconditions_ingest:{secrets.token_hex(16)}@{host}:5432/openconditions"
            ),
            "OPENCONDITIONS_CONTRIBUTIONS_DATABASE_URL": "",
            "OPENCONDITIONS_FEDERATION_DATABASE_URL": "",
            ADMIN: f"postgres://postgres:{password}@{host}:5432/openconditions",
        }
        if self.bundled:
            self.settings["POSTGRES_PASSWORD"] = password
        for name in ("compose.yaml", "compose.bundled.yaml"):
            (directory / name).write_bytes((COMPOSE / name).read_bytes())
        override = """networks:
  default:
    internal: true
services:
  ingest:
    ports: !reset []
"""
        if image:
            override += f"    image: {json.dumps(image)}\n"
            (directory / "candidate.yaml").write_text(
                f"services:\n  bootstrap:\n    image: {json.dumps(image)}\n"
            )
        (directory / "smoke.yaml").write_text(override)

    def compose(self, *args, setup=False, without=(), **options):
        lines = [f"{k}={v}" for k, v in self.settings.items() if k not in without]
        (self.directory / ".env").write_text("\n".join(lines) + "\n")
        base = ["compose", "--env-file", ".env", "-p", self.project, "-f", "compose.yaml"]
        if self.bundled or setup:
            base += ["-f", "compose.bundled.yaml"]
            if (self.directory / "candidate.yaml").exists():
                base += ["-f", "candidate.yaml"]
        return docker(*base, "-f", "smoke.yaml", *args, cwd=self.directory, **options)

    def config(self, *, setup=False):
        config = json.loads(self.compose("config", "--format", "json", setup=setup).stdout)
        # Check the resolved inputs before any container starts, including
        # environment-backed secrets that config omits from the service model.
        inputs = self.compose("config", "--environment", setup=setup).stdout.splitlines()
        for key in (ADMIN, "OPENCONDITIONS_INGEST_DATABASE_URL"):
            values = [line for line in inputs if line.startswith(f"{key}=")]
            expected_value = [f"{key}={self.settings[key]}"] if key in self.settings else []
            if values != expected_value:
                sys.exit(f"unexpected {key} in smoke configuration")
        services = config["services"]
        expected = {"ingest"}
        if self.bundled or setup:
            expected.update({"postgis", "bootstrap"})
        network = config["networks"]
        if (
            set(services) != expected
            or set(network) != {"default"}
            or network["default"].get("internal") is not True
            or any(s.get("ports") or set(s["networks"]) != {"default"} for s in services.values())
        ):
            sys.exit("unexpected services, network or published ports in smoke configuration")
        return services

    def up(self, *options):
        result = self.compose("up", "--detach", "--wait", "--pull", "never", *options, check=False)
        if result.returncode:
            logs = self.compose("logs", "--no-color", "--tail", "60", check=False).stdout
            sys.exit(f"the deployment did not become healthy:\n{result.stderr}\n{logs}")

    def container(self, service):
        return self.compose("ps", "--all", "-q", service).stdout.strip()

    def refuses(self, variable, expected):
        result = self.compose("up", "--detach", "--pull", "never", without=[variable], check=False)
        if result.returncode == 0 or expected not in result.stderr:
            sys.exit(f"starting without {variable} did not stop with a clear message")
        self.down()

    def refuses_bad_login(self):
        admin = self.settings[ADMIN]
        self.settings[ADMIN] = (
            f"postgres://postgres:{secrets.token_hex(16)}@postgis:5432/openconditions"
        )
        result = self.compose("up", "--detach", "--pull", "never", check=False)
        bootstrap = self.container("bootstrap")
        if not result.returncode or not bootstrap:
            sys.exit("a rejected administrator login did not stop bundled startup")
        state = inspect_state(bootstrap)
        if state["Status"] != "exited" or state["ExitCode"] != 1:
            sys.exit("bootstrap did not fail as expected")
        ingest = self.container("ingest")
        if ingest and inspect_state(ingest)["Status"] != "created":
            sys.exit("ingest started despite failed bootstrap")
        self.settings[ADMIN] = admin
        self.down()

    def recovers_from_a_blank_key(self):
        key = self.settings["OPENCONDITIONS_SECRETS_KEY"]
        self.settings["OPENCONDITIONS_SECRETS_KEY"] = ""
        result = self.compose("up", "--detach", "--wait", "--pull", "never", check=False)
        logs = self.compose("logs", "--no-color", "ingest").stdout
        if result.returncode == 0 or "OPENCONDITIONS_SECRETS_KEY is required" not in logs:
            sys.exit(f"expected a clear refusal for a blank secrets key:\n{result.stderr}\n{logs}")
        self.settings["OPENCONDITIONS_SECRETS_KEY"] = key
        self.up()

    def down(self):
        # Even run --no-deps bootstrap may create an unused PostGIS volume.
        self.compose("down", "--volumes", "--timeout", "30", setup=True)


def inspect_state(container):
    return json.loads(docker("inspect", "-f", "{{json .State}}", container).stdout)


def check_persistence(deployment, database, replace_external=None):
    def sql(statement):
        command = ("psql", "-U", "postgres", "-d", "openconditions", "-Atqc", statement)
        return docker("exec", database(), *command).stdout.strip()

    def in_volume(script):
        return deployment.compose("exec", "-T", "ingest", "sh", "-c", script).stdout.strip()

    identity = "SELECT instance_id FROM conditions.instance_identity"
    if sql(identity) != INSTANCE_ID:
        sys.exit("the instance id was not sealed")
    sql(f"COMMENT ON SCHEMA conditions IS '{MARKER}'")
    in_volume(f"echo {MARKER} > /data/{MARKER}")
    old_ingest, old_database = deployment.container("ingest"), database()
    # Do not target ingest alone. Replace the database container as well.
    deployment.compose("stop", "ingest")
    if replace_external:
        replace_external()
    deployment.up("--force-recreate")
    if old_ingest == deployment.container("ingest") or old_database == database():
        sys.exit("the restart did not replace both ingest and database containers")
    kept = [
        sql(identity),
        sql("SELECT obj_description('conditions'::regnamespace)"),
        in_volume(f"cat /data/{MARKER}"),
    ]
    if kept != [INSTANCE_ID, MARKER, MARKER]:
        sys.exit(f"the restart lost data: {kept}")


def approves_a_feed(deployment, database):
    """Review and approve one feed as an operator does after the first start."""

    def approved():
        statement = "SELECT count(*) FROM conditions.source_approval WHERE review IS NOT NULL"
        command = ("psql", "-U", "postgres", "-d", "openconditions", "-Atqc", statement)
        return docker("exec", database(), *command).stdout.strip()

    if approved() != "0":
        sys.exit("the first start approved a feed nobody reviewed")
    change = ("--approve", REVIEWED_FEED)
    instance = ("exec", "-T", "ingest", "node", "dist/instance.js")
    preview = json.loads(deployment.compose(*instance, "preview", "--json", *change).stdout)
    if approved() != "0":
        sys.exit("a preview approved the feed it only had to show")
    decision = ("--preview", preview["token"], "--reason", "Compose smoke test")
    deployment.compose(*instance, "apply", *change, *decision)
    # Twice: an unchanged restart keeps the approval.
    for _ in range(2):
        if approved() != "1":
            sys.exit("the reviewed feed was not approved")
        deployment.up("--force-recreate", "--no-deps", "ingest")
    if approved() != "1":
        sys.exit("a restart lost the approval")


def survives_emergencies(deployment, database):
    """Run what docs/feeds.md and docs/identity.md have an operator do while ingest is stopped."""

    def one_off(*command, check=True):
        instance = ("run", "--rm", "--no-deps", "-T", "ingest", "node", "dist/instance.js")
        return deployment.compose(*instance, *command, check=check)

    def polls():
        statement = (
            "SELECT count(*) FROM conditions.source_approval"
            f" WHERE source_id = '{REVIEWED_FEED}' AND review IS NOT NULL AND blocked IS NULL"
        )
        command = ("psql", "-U", "postgres", "-d", "openconditions", "-Atqc", statement)
        return docker("exec", database(), *command).stdout.strip()

    rekey = ("setup", "rekey", "--discard-sealed", "--reason", "Compose smoke test")
    if one_off(*rekey, check=False).returncode == 0:
        sys.exit("the secrets key was replaced under a running service")
    deployment.compose("stop")
    deployment.compose("up", "--detach", "--wait", "--pull", "never", "postgis")
    denied = one_off("deny", REVIEWED_FEED, "--reason", "Compose smoke test").stdout
    if not denied.startswith("Denied") or REVIEWED_FEED not in denied or polls() != "0":
        sys.exit(f"a feed could not be denied while ingest was stopped:\n{denied}")
    deployment.settings["OPENCONDITIONS_SECRETS_KEY"] = secrets.token_hex(32)
    one_off(*rekey)
    deployment.up()
    status = json.loads(one_off("status", "--json").stdout)
    if "unreadable" in status or polls() != "0":
        sys.exit("the instance did not go on as it was under a new secrets key")


def bundled(directory, image):
    deployment = Deployment(directory, image, "postgis", secrets.token_hex(16))
    services = deployment.config()
    for service in ("postgis", "ingest"):
        pin = services[service]["image"]
        if docker("image", "inspect", pin, check=False).returncode:
            if service == "ingest" and image:
                sys.exit("the candidate image is not loaded")
            docker("pull", pin)
    try:
        for variable, expected in {
            "OPENCONDITIONS_INSTANCE_ID": "choose the permanent id of this instance",
            "OPENCONDITIONS_SECRETS_KEY": "OPENCONDITIONS_SECRETS_KEY",
        }.items():
            deployment.refuses(variable, expected)
        deployment.refuses_bad_login()
        deployment.recovers_from_a_blank_key()
        check_persistence(deployment, lambda: deployment.container("postgis"))
        # The published pins can predate the review command.
        if image:
            approves_a_feed(deployment, lambda: deployment.container("postgis"))
            survives_emergencies(deployment, lambda: deployment.container("postgis"))
    finally:
        deployment.down()


def external(directory, image):
    password = secrets.token_hex(16)
    name = f"oc-smoke-db-{uuid.uuid4().hex[:12]}"
    deployment = Deployment(directory, image, name, password)
    postgis = deployment.config(setup=True)["postgis"]["image"]
    network = f"{deployment.project}_default"
    volume = docker("volume", "create").stdout.strip()
    db = ""

    def start_database():
        nonlocal db
        db = docker(
            *("run", "--pull", "never", "--detach", "--name", name, "--network", network),
            *("--volume", f"{volume}:/var/lib/postgresql"),
            *("-e", f"POSTGRES_PASSWORD={password}", "-e", "POSTGRES_DB=openconditions", postgis),
        ).stdout.strip()
        docker(
            "exec", db, "sh", "-c",
            "until pg_isready -h 127.0.0.1 -U postgres -d openconditions -q; do sleep 1; done",
            timeout=90,
        )

    def replace_database():
        docker("stop", db)
        docker("rm", db)
        start_database()

    try:
        deployment.config()
        deployment.compose("create", "--pull", "never", "ingest")
        start_database()
        deployment.compose("run", "--rm", "--no-deps", "bootstrap", setup=True)
        del deployment.settings[ADMIN]
        deployment.config()
        deployment.up()
        check_persistence(deployment, lambda: db, replace_database)
    finally:
        removed = docker("rm", "--force", "--volumes", db, check=False) if db else None
        volume_removed = docker("volume", "rm", volume, check=False)
        deployment.down()
        if (removed and removed.returncode) or volume_removed.returncode:
            sys.exit("could not clean up the external test database")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    source = parser.add_mutually_exclusive_group(required=True)
    source.add_argument("--archive", type=Path, help="the qualified OCI archive of ingest")
    source.add_argument("--image", help="an ingest image the daemon already has")
    source.add_argument("--published", action="store_true", help="use the release pins unchanged")
    options = parser.parse_args()
    image = load(options.archive) if options.archive else options.image
    for mode in (bundled, external):
        with tempfile.TemporaryDirectory(prefix="oc-smoke-") as directory:
            mode(Path(directory), image)
        print(f"✓ {mode.__name__} database: started, replaced containers and kept data", flush=True)


if __name__ == "__main__":
    main()
