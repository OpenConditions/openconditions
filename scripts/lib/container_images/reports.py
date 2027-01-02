"""Qualification report verification and matrix evidence collection."""

from __future__ import annotations

import os
import re
import sys
from datetime import datetime, timedelta

from .archive import inspect_archive
from .common import (
    IMAGES,
    QUALIFICATION_INSTANCE_ID,
    TRIVY,
    decode,
    fail,
    json_file,
    regular,
    sha,
)

# Trivy's publisher renews the DB every six hours and calls it outdated after a
# day. Its updates can stand still for longer (they were switched off on 31
# December 2026), which must not stop every change here at once. Findings
# published since the DB was made are missed until it is renewed.
MAX_SCANNER_DB_AGE = timedelta(days=3)


def execution():
    if os.environ.get("GITHUB_ACTIONS") != "true":
        return {"kind": "local", "runId": None, "attempt": None}
    values = [os.environ.get(name, "") for name in ("GITHUB_RUN_ID", "GITHUB_RUN_ATTEMPT")]
    if not all(re.fullmatch(r"[1-9][0-9]*", value) for value in values):
        fail("invalid workflow run/attempt")
    return {"kind": "github", "runId": int(values[0]), "attempt": int(values[1])}


def verify_reports(directory, image, source, expected_execution):
    identity = inspect_archive(directory / "image.oci.tar")
    if json_file(directory / "identity.json") != identity:
        fail("image identity mismatch")
    names = (
        "scan.json",
        "sbom.cdx.json",
        "runtime.json",
        "build-metadata.json",
        "scanner-db.json",
    )
    raw = {name: regular(directory / name) for name in names}
    data = {name: decode(value) for name, value in raw.items()}
    metadata = data["build-metadata.json"]
    if (
        metadata.get("containerimage.config.digest") != identity["configDigest"]
        or metadata.get("containerimage.digest") != identity["platformManifestDigest"]
        or not metadata.get("buildx.build.ref")
    ):
        fail("build metadata image identity mismatch")
    title = (
        "OpenConditions OpenLR resolver"
        if image == "openlr-resolver"
        else f"OpenConditions {image}"
    )
    if identity.get("title") != title:
        fail("image role/recipe identity mismatch")
    scan = data["scan.json"]
    if (
        scan.get("SchemaVersion") != 2
        or scan.get("Metadata", {}).get("ImageID") != identity["configDigest"]
    ):
        fail("scanner image/config identity mismatch")
    results = scan.get("Results")
    language = "python-pkg" if image == "openlr-resolver" else "node-pkg"
    if not isinstance(results, list) or not {"alpine", language}.issubset(
        {r.get("Type") for r in results}
    ):
        fail("missing OS or language scan coverage")
    for result in results:
        if result.get("Type") in ("alpine", language) and not result.get("Packages"):
            fail("missing package inventory in scanner coverage")
        vulns = result.get("Vulnerabilities", [])
        if vulns is None:
            vulns = []
        if not isinstance(vulns, list) or vulns:
            fail("image vulnerability finding or malformed scanner result")
    db = data["scanner-db.json"]
    updated, scanned, outdated = stamps = [
        datetime.fromisoformat(value)
        for value in (db["UpdatedAt"], scan["CreatedAt"], db["NextUpdate"])
    ]
    if (
        db.get("Version") != 2
        or any(stamp.utcoffset() is None for stamp in stamps)
        or not updated <= scanned <= updated + MAX_SCANNER_DB_AGE
    ):
        fail(f"scanner DB was older than {MAX_SCANNER_DB_AGE.days} days at scan time")
    if scanned > outdated:
        print(
            f"::warning::{image} was scanned with a vulnerability DB of {updated.isoformat()}: "
            "its publisher has not renewed it, and later findings are missed",
            file=sys.stderr,
        )
    sbom = data["sbom.cdx.json"]
    properties = sbom.get("metadata", {}).get("component", {}).get("properties", [])
    ids = [p.get("value") for p in properties if p.get("name") == "aquasecurity:trivy:ImageID"]
    tools = sbom.get("metadata", {}).get("tools", {}).get("components", [])
    if (
        sbom.get("bomFormat") != "CycloneDX"
        or ids != [identity["configDigest"]]
        or not sbom.get("components")
    ):
        fail("missing/incorrect SBOM image binding")
    if not any(t.get("name") == "trivy" and t.get("version") == "0.77.0" for t in tools):
        fail("unqualified SBOM scanner version")
    runtime = data["runtime.json"]
    if (
        runtime.get("passed") is not True
        or runtime.get("health") != "healthy"
        or runtime.get("identity") != identity
    ):
        fail("runtime image/health qualification missing")
    if len(runtime.get("cleanup", [])) != 3 or not all(
        r.get("absent") is True and r.get("removalExit") == 0 for r in runtime["cleanup"]
    ):
        fail("runtime resources not cleaned")
    if not re.fullmatch(r"19[0-9]{4}\|3\.[0-9.]+", runtime.get("physicalPostGIS", "")):
        fail("missing physical PG19 evidence")
    expected_checks = (
        {"openlrGraphHttpNative"}
        if image == "openlr-resolver"
        else {"httpNativeCrypto", "migratedTables", "sealedInstanceId"}
    )
    if image == "ingest":
        expected_checks |= {
            "osmiumVersion",
            "osmiumFileInfo",
            "bundledFeedsMigrationsImpit",
        }
    if set(runtime.get("checks", {})) != expected_checks:
        fail("missing required runtime/native checks")
    cleaned = runtime["cleanup"]
    if len({r.get("name") for r in cleaned}) != 3 or sorted(r.get("kind") for r in cleaned) != [
        "container",
        "container",
        "network",
    ]:
        fail("duplicate/missing runtime resource cleanup")
    possible = {
        identity["configDigest"],
        identity["platformManifestDigest"],
        "sha256:" + identity["ociIndexContentSha256"],
    }
    if runtime.get("dockerRuntimeImageId") not in possible:
        fail("runtime image identity is not bound")
    checks = runtime["checks"]
    if image == "openlr-resolver":
        native = checks["openlrGraphHttpNative"]
        if (
            native.get("graphCounts") != [5, 5]
            or native.get("invalidReferenceStatus") != 400
            or native.get("match", {}).get("confidence", 0) <= 0.5
        ):
            fail("OpenLR native/HTTP graph qualification missing")
    else:
        status = checks["httpNativeCrypto"]
        service = (
            "openconditions-federation-api" if image == "federation" else "openconditions-" + image
        )
        if (
            status.get("status") != "ok"
            or status.get("service") != service
            or type(checks["migratedTables"]) is not int
            or checks["migratedTables"] < 10
        ):
            fail("runtime HTTP/migrations qualification missing")
        if checks["sealedInstanceId"] != QUALIFICATION_INSTANCE_ID:
            fail("runtime instance id seal qualification missing")
        if image == "ingest" and (
            checks["bundledFeedsMigrationsImpit"] is not True
            or not checks["osmiumVersion"].startswith("osmium version 1.19.1")
            or checks["osmiumFileInfo"].get("data", {}).get("count", {}).get("nodes", 0) < 5
        ):
            fail("ingest native/bundled input qualification missing")
    loaded = runtime.get("loadedImageCleanup", {})
    if type(loaded.get("owned")) is not bool or (
        loaded.get("owned")
        and (loaded.get("absent") is not True or loaded.get("removalExit") != 0)
    ):
        fail("loaded image cleanup not confirmed")
    return {
        "schemaVersion": 1,
        "image": image,
        "sourceSha": source,
        "execution": expected_execution,
        "identity": identity,
        "artifacts": {name: sha(value) for name, value in raw.items()},
        "scannerImage": TRIVY,
        "releaseAuthority": False,
    }


def collect(directory, source):
    if os.environ.get("IMAGE_BUILD_RESULT") != "success":
        fail("image matrix did not succeed")
    current = execution()
    if current["kind"] != "github":
        fail("matrix collection requires workflow run/attempt")
    names = {f"image-{image}-{current['attempt']}" for image in IMAGES}
    if not directory.is_dir() or {p.name for p in directory.iterdir()} != names:
        fail("missing or unexpected matrix artifacts")
    for image in IMAGES:
        path = directory / f"image-{image}-{current['attempt']}"
        if path.is_symlink() or not path.is_dir():
            fail("unsafe artifact directory")
        expected = verify_reports(path, image, source, current)
        if json_file(path / "qualified.json") != expected:
            fail("stale/mismatched qualification receipt")
    return {
        "images": list(IMAGES),
        "sourceSha": source,
        "execution": current,
        "releaseAuthority": False,
    }
