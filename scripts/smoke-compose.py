#!/usr/bin/env python3
"""Starts deploy/compose from empty volumes, with a bundled and an external database."""

from __future__ import annotations

import argparse
import json
import re
import secrets
import subprocess
import sys
import tempfile
import uuid
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
COMPOSE_FILE = ROOT / "deploy/compose/compose.yaml"
INSTANCE_ID = "smoke.example.org"
MARKER = "smoke-marker"


def docker(*args, check=True, stdin=None, timeout=300):
    result = subprocess.run(
        ["docker", *args],
        input=stdin,
        capture_output=True,
        text=True,
        timeout=timeout,
        check=False,
    )
    if check and result.returncode:
        sys.exit(f"docker {' '.join(args[:6])} failed:\n{result.stdout}\n{result.stderr}")
    return result


def load(archive):
    output = docker("load", "--input", str(archive)).stdout
    match = re.search(r"Loaded image(?: ID)?: (\S+)", output)
    if not match:
        sys.exit("docker load named no image")
    return match[1]


class Deployment:
    """One Compose project of its own, in a directory of its own."""

    def __init__(self, directory, image, settings):
        self.project = f"oc-smoke-{uuid.uuid4().hex[:12]}"
        self.directory = directory
        self.settings = settings
        services = ("bootstrap", "ingest")
        # Compose reads JSON as YAML. Any host port: 4100 may be taken.
        (directory / "smoke.json").write_text(
            json.dumps({"services": {s: {"image": image} for s in services}})
        )
        (directory / "compose.yaml").write_bytes(COMPOSE_FILE.read_bytes())
        # Nothing here may contact a provider or fetch a catalogue.
        (directory / "ingest.env").write_text("OPENCONDITIONS_FEEDS_REMOTE_ENABLED=false\n")

    def compose(self, *args, without=(), **options):
        lines = [f"{k}={v}" for k, v in self.settings.items() if k not in without]
        (self.directory / ".env").write_text("\n".join(lines) + "\n")
        base = ["compose", "--project-directory", str(self.directory), "-p", self.project]
        for name in ("compose.yaml", "smoke.json"):
            base += ["-f", str(self.directory / name)]
        return docker(*base, *args, **options)

    def up(self, *options):
        result = self.compose("up", "--detach", "--wait", *options, "ingest", check=False)
        if result.returncode:
            logs = self.compose("logs", "--no-color", "--tail", "60", check=False).stdout
            sys.exit(f"the deployment did not become healthy:\n{result.stderr}\n{logs}")

    def refuses(self, variable, expected):
        """Without `variable`, ingest may not start and the message must say why."""
        result = self.compose("up", "--detach", "ingest", without=[variable], check=False)
        if result.returncode == 0 or expected not in result.stderr:
            sys.exit(f"starting without {variable} did not stop with a clear message")
        self.down()

    def recovers_from_a_blank_key(self):
        """As with an unedited copy of the example: ingest says so, then the key is filled in."""
        key = self.settings["OPENCONDITIONS_SECRETS_KEY"]
        self.settings["OPENCONDITIONS_SECRETS_KEY"] = ""
        result = self.compose("up", "--detach", "--wait", "ingest", check=False)
        logs = self.compose("logs", "--no-color", "ingest").stdout
        if result.returncode == 0 or "OPENCONDITIONS_SECRETS_KEY is required" not in logs:
            sys.exit("starting with a blank secrets key did not stop with a clear message")
        self.settings["OPENCONDITIONS_SECRETS_KEY"] = key
        self.up()
        self.down()

    def down(self):
        # Every profile: `run bootstrap` creates the volume of the one it is in.
        self.compose(*("--profile", "*", "down", "--volumes", "--timeout", "30"), check=False)


def settings(host, admin_password, **more):
    ingest_password = secrets.token_hex(16)
    return {
        "OPENCONDITIONS_INSTANCE_ID": INSTANCE_ID,
        "OPENCONDITIONS_SECRETS_KEY": secrets.token_hex(32),
        "OPENCONDITIONS_INGEST_FEEDS": "*",
        # Every feed is left to another process, so none is polled.
        "OPENCONDITIONS_HEAVY_FEEDS": "*",
        "OPENCONDITIONS_INGEST_LISTEN": "127.0.0.1:0",
        "OPENCONDITIONS_INGEST_DATABASE_URL": (
            f"postgres://openconditions_ingest:{ingest_password}@{host}:5432/openconditions"
        ),
        "OPENCONDITIONS_CONTRIBUTIONS_DATABASE_URL": "",
        "OPENCONDITIONS_FEDERATION_DATABASE_URL": "",
        "OPENCONDITIONS_ADMIN_DATABASE_URL": (
            f"postgres://postgres:{admin_password}@{host}:5432/openconditions"
        ),
        **more,
    }


def check_persistence(deployment, database):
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
    # New containers on the same volumes, as after an update.
    deployment.up("--force-recreate")
    kept = [
        sql(identity),
        sql("SELECT obj_description('conditions'::regnamespace)"),
        in_volume(f"cat /data/{MARKER}"),
    ]
    if kept != [INSTANCE_ID, MARKER, MARKER]:
        sys.exit(f"the restart lost data: {kept}")


def bundled(directory, image):
    password = secrets.token_hex(16)
    deployment = Deployment(
        directory,
        image,
        settings("postgis", password, COMPOSE_PROFILES="postgis", POSTGRES_PASSWORD=password),
    )
    try:
        for variable, expected in {
            "OPENCONDITIONS_INSTANCE_ID": "choose the permanent id of this instance",
            "OPENCONDITIONS_INGEST_FEEDS": "name the feeds to poll",
            "OPENCONDITIONS_SECRETS_KEY": "OPENCONDITIONS_SECRETS_KEY",
        }.items():
            deployment.refuses(variable, expected)
        deployment.recovers_from_a_blank_key()
        deployment.up()
        check_persistence(deployment, lambda: deployment.compose("ps", "-q", "postgis").stdout.strip())
    finally:
        deployment.down()


def external(directory, image):
    password = secrets.token_hex(16)
    name = f"oc-smoke-db-{uuid.uuid4().hex[:12]}"
    deployment = Deployment(directory, image, settings(name, password))
    config = deployment.compose("--profile", "postgis", "config", "--format", "json").stdout
    postgis = json.loads(config)["services"]["postgis"]["image"]
    network = f"{deployment.project}_default"
    try:
        # Created by Compose, so that the database can join before anything starts.
        deployment.compose("create", "ingest")
        docker(
            *("run", "--detach", "--name", name, "--network", network),
            *("-e", f"POSTGRES_PASSWORD={password}", "-e", "POSTGRES_DB=openconditions"),
            *("--health-cmd", "pg_isready -h 127.0.0.1 -U postgres -d openconditions"),
            *("--health-interval", "2s", "--health-retries", "60", postgis),
        )
        docker("exec", name, "sh", "-c", "until pg_isready -h 127.0.0.1 -q; do sleep 1; done")
        deployment.compose("run", "--rm", "--no-deps", "bootstrap")
        deployment.up()
        if deployment.compose("ps", "--all", "-q", "postgis").stdout.strip():
            sys.exit("the bundled database started beside the external one")
        check_persistence(deployment, lambda: name)
    finally:
        docker("rm", "--force", "--volumes", name, check=False)
        deployment.down()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    source = parser.add_mutually_exclusive_group(required=True)
    source.add_argument("--archive", type=Path, help="the qualified OCI archive of ingest")
    source.add_argument("--image", help="an ingest image the daemon already has")
    options = parser.parse_args()
    image = options.image or load(options.archive)
    for mode in (bundled, external):
        with tempfile.TemporaryDirectory(prefix="oc-smoke-") as directory:
            mode(Path(directory), image)
        print(f"✓ {mode.__name__} database: started, restarted and kept its data", flush=True)


if __name__ == "__main__":
    main()
