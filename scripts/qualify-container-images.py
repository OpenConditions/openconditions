#!/usr/bin/env python3
"""Nonpublishing, single-platform PR image qualification. Never release authority."""

from __future__ import annotations

import argparse
import importlib
import json
import re
import subprocess
import sys
import tarfile
import tempfile
from pathlib import Path

_LIB_DIR = str(Path(__file__).resolve().parent / "lib")
if _LIB_DIR not in sys.path:
    sys.path.insert(0, _LIB_DIR)

_helpers = importlib.import_module("container_images")

PLATFORM = "linux/amd64"
IMAGES = {
    "ingest": (".", 4100),
    "contributions-api": (".", 4200),
    "federation": (".", 4300),
    "openlr-resolver": ("services/openlr-resolver", 4200),
}
if _helpers.PLATFORM != PLATFORM or _helpers.IMAGES != IMAGES:
    _helpers.fail("container image build context/platform contract mismatch")
TRIVY = _helpers.TRIVY
POSTGIS = _helpers.POSTGIS
DIGEST = _helpers.DIGEST
QUALIFICATION_INSTANCE_ID = _helpers.QUALIFICATION_INSTANCE_ID

OPENLR_SMOKE = _helpers.OPENLR_SMOKE
SEAL_SECRETS_KEY_CHECK = _helpers.SEAL_SECRETS_KEY_CHECK
SEAL_INSTANCE_ID = _helpers.SEAL_INSTANCE_ID

TRIVY_DB_REPOSITORIES = _helpers.TRIVY_DB_REPOSITORIES
TRIVY_DB_ROUNDS = _helpers.TRIVY_DB_ROUNDS
TRIVY_DB_RETRY_SECONDS = _helpers.TRIVY_DB_RETRY_SECONDS

fail = _helpers.fail
pairs = _helpers.pairs
decode = _helpers.decode
regular = _helpers.regular
json_file = _helpers.json_file
sha = _helpers.sha
file_sha = _helpers.file_sha
write_json = _helpers.write_json
command = _helpers.command
snapshot = _helpers.snapshot
absent = _helpers.absent
remove_owned = _helpers.remove_owned
inspect_archive = _helpers.inspect_archive
inspect_stream = _helpers.inspect_stream
execution = _helpers.execution
verify_reports = _helpers.verify_reports
collect = _helpers.collect
ingest_migration_script = _helpers.ingest_migration_script
runtime_smoke = _helpers.runtime_smoke
run_scanner = _helpers.run_scanner


def download_scanner_db(cache, output):
    return _helpers.download_scanner_db(cache, output, retry_seconds=TRIVY_DB_RETRY_SECONDS)


def scan_image(layout, output, work):
    return _helpers.scan_image(layout, output, work, retry_seconds=TRIVY_DB_RETRY_SECONDS)


def qualify(image, output, source):
    if output.exists():
        fail("output must be a new directory; never reuse a stale receipt")
    output.mkdir(parents=True)
    try:
        with tempfile.TemporaryDirectory(prefix="oc-image-qualification-") as temporary:
            work = Path(temporary)
            checkout = snapshot(Path.cwd(), source, work)
            with (output / "build.log").open("w") as log:
                command(
                    [
                        "docker",
                        "buildx",
                        "build",
                        "--platform",
                        PLATFORM,
                        "--provenance=false",
                        "--progress=plain",
                        "--file",
                        str(checkout / f"services/{image}/Dockerfile"),
                        # The importer release the image carries names its commit.
                        *(
                            ["--build-arg", f"OPENCONDITIONS_SOURCE_COMMIT={source}"]
                            if image == "ingest"
                            else []
                        ),
                        "--metadata-file",
                        str(output / "build-metadata.json"),
                        "--output",
                        f"type=oci,dest={output / 'image.oci.tar'}",
                        str(checkout / IMAGES[image][0]),
                    ],
                    log=log,
                    timeout=7200,
                )
            layout = work / "layout"
            identity = inspect_archive(output / "image.oci.tar", layout)
            write_json(output / "identity.json", identity)
            runtime_smoke(image, identity, checkout, output)
            scan_image(layout, output, work)
            result = verify_reports(output, image, source, execution())
            write_json(output / "qualified.json", result)
            return result
    except Exception:
        # All partial files are retained for debugging, but never a green marker.
        if (output / "qualified.json").exists():
            fail("unexpected qualification marker after failure")
        raise


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="mode", required=True)
    inspect = sub.add_parser("inspect")
    inspect.add_argument("--archive", required=True, type=Path)
    for mode in ("qualify", "collect", "verify"):
        cmd = sub.add_parser(mode)
        cmd.add_argument("--source", required=True)
        if mode in ("qualify", "verify"):
            cmd.add_argument("--image", required=True, choices=IMAGES)
            cmd.add_argument(
                "--output" if mode == "qualify" else "--directory",
                required=True,
                type=Path,
            )
        else:
            cmd.add_argument("--directory", required=True, type=Path)
    args = parser.parse_args()
    if args.mode == "inspect":
        result = inspect_archive(args.archive)
    else:
        if not re.fullmatch(r"[0-9a-f]{40}", args.source):
            fail("source must be an immutable 40-hex SHA")
        if args.mode == "collect":
            result = collect(args.directory, args.source)
        elif args.mode == "verify":
            result = verify_reports(args.directory, args.image, args.source, execution())
        else:
            result = qualify(args.image, args.output.resolve(), args.source)
    print(json.dumps(result))


if __name__ == "__main__":
    try:
        main()
    except (
        ValueError,
        OSError,
        KeyError,
        TypeError,
        tarfile.TarError,
        subprocess.SubprocessError,
    ) as error:
        print(f"Image qualification failed: {error}", file=sys.stderr)
        sys.exit(1)
