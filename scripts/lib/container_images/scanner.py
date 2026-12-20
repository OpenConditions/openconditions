"""Sandboxed Trivy vulnerability DB download, image scanning, and SBOM export."""

from __future__ import annotations

import os
import time
import uuid

from .common import PLATFORM, TRIVY, command, fail, json_file, remove_owned, write_json

# Trivy's own defaults, tried one at a time. Given both, Trivy 0.76 gives up
# when the first one fails partway through a download (a 404 for a layer of
# mirror.gcr.io's copy) instead of trying the second.
TRIVY_DB_REPOSITORIES = (
    "mirror.gcr.io/aquasec/trivy-db:2",
    "ghcr.io/aquasecurity/trivy-db:2",
)
TRIVY_DB_ROUNDS = 3
TRIVY_DB_RETRY_SECONDS = 20


def run_scanner(mounts, trivy_args, log, *, check=True):
    """One sandboxed Trivy container, removed afterwards whatever its outcome."""
    label = uuid.uuid4().hex
    container = f"oc-image-scan-{label}"
    args = [
        "docker",
        "run",
        "--rm",
        "--name",
        container,
        "--label",
        f"openconditions.qualification={label}",
        "--platform",
        PLATFORM,
        "--cpus",
        "2",
        "--memory",
        "2g",
        # Bind mounts retain runner ownership on Linux. With all
        # capabilities dropped, container root cannot bypass their DAC.
        "--user",
        f"{os.geteuid()}:{os.getegid()}",
        "--cap-drop",
        "ALL",
        "--security-opt",
        "no-new-privileges",
        "--read-only",
        "--tmpfs",
        "/tmp:rw,nosuid,nodev,size=512m",
    ]
    for mount in mounts:
        args += ["--mount", mount]
    try:
        return command([*args, TRIVY, *trivy_args], log=log, check=check, timeout=1000)
    finally:
        cleanup = remove_owned("container", container, label)
        if not cleanup["absent"] or cleanup["removalExit"] != 0:
            fail("scanner container cleanup could not be confirmed")


def download_scanner_db(cache, output, *, retry_seconds=TRIVY_DB_RETRY_SECONDS):
    """
    Fetches the vulnerability DB into the cache before any scan, so that a
    registry hiccup is retried and reported as what it is, and both reports
    are made against the same DB.
    """
    mounts = [f"type=bind,src={cache},dst=/cache"]
    with (output / "scanner-db.log").open("w") as log:
        for attempt in range(1, TRIVY_DB_ROUNDS + 1):
            for repository in TRIVY_DB_REPOSITORIES:
                log.write(f"attempt {attempt}: {repository}\n")
                log.flush()
                result = run_scanner(
                    mounts,
                    [
                        "image",
                        "--cache-dir",
                        "/cache",
                        "--download-db-only",
                        "--db-repository",
                        repository,
                        "--timeout",
                        "10m",
                        "--no-progress",
                    ],
                    log,
                    check=False,
                )
                if result.returncode == 0:
                    return
            if attempt < TRIVY_DB_ROUNDS:
                time.sleep(retry_seconds * attempt)
    fail(
        "scanner vulnerability DB download failed from every repository "
        f"in {TRIVY_DB_ROUNDS} rounds; inspect scanner-db.log"
    )


def scan_image(layout, output, work, *, retry_seconds=TRIVY_DB_RETRY_SECONDS):
    cache = work / "trivy-cache"
    cache.mkdir()
    download_scanner_db(cache, output, retry_seconds=retry_seconds)
    mounts = [
        f"type=bind,src={layout},dst=/input,readonly",
        f"type=bind,src={output},dst=/output",
        f"type=bind,src={cache},dst=/cache",
    ]
    for mode, name in (("json", "scan.json"), ("cyclonedx", "sbom.cdx.json")):
        trivy_args = [
            "image",
            "--cache-dir",
            "/cache",
            "--skip-db-update",
            "--input",
            "/input",
            "--config",
            "",
            "--ignorefile",
            "",
            "--scanners",
            "vuln",
            "--list-all-pkgs",
            "--severity",
            "UNKNOWN,LOW,MEDIUM,HIGH,CRITICAL",
            "--parallel",
            "2",
            "--format",
            mode,
            "--output",
            f"/output/{name}",
            "--timeout",
            "15m",
            "--no-progress",
        ]
        # SBOM generation alone does not enforce a zero-finding policy.
        if mode == "json":
            trivy_args += ["--exit-code", "1"]
        with (output / f"{name}.log").open("w") as log:
            result = run_scanner(mounts, trivy_args, log, check=False)
        if result.returncode:
            fail(
                f"image scan ({mode}) failed (exit {result.returncode}): "
                f"a finding or a scanner error; inspect {name}.log"
            )
        if mode == "json":
            write_json(output / "scanner-db.json", json_file(cache / "db/metadata.json"))
