"""Shared constants, strict file/JSON/hash helpers, Git snapshots, and Docker cleanup."""

from __future__ import annotations

import hashlib
import json
import os
import re
import stat
import subprocess
import tarfile
from typing import NoReturn

PLATFORM = "linux/amd64"
IMAGES = {
    "ingest": (".", 4100),
    "contributions-api": (".", 4200),
    "federation": (".", 4300),
    "openlr-resolver": ("services/openlr-resolver", 4200),
}
TRIVY = (
    "aquasec/trivy:0.77.0@sha256:"
    "6c905f47039ccead7e05e9c452b9a880e02d5a410d7eb6b70fa71fd9f7f54a36"
)
POSTGIS = (
    "ghcr.io/baosystems/postgis:19-3.7@sha256:"
    "3b2dd2f3245f62658591f8e8ca18fc39c3c4d0421d2b48cdcb3dc545a284e731"
)
DIGEST = re.compile(r"sha256:[0-9a-f]{64}\Z")

# The instance id every service of the fixture runs with. The ingest service
# seals it after migrating; the contributions and federation services wait for
# that row and refuse another id.
QUALIFICATION_INSTANCE_ID = "qualification.example.org"


def fail(message: str) -> NoReturn:
    raise ValueError(message)


def pairs(items):
    result = {}
    for key, value in items:
        if key in result:
            fail("duplicate JSON key")
        result[key] = value
    return result


def decode(data):
    return json.loads(data, object_pairs_hook=pairs)


def regular(path):
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
    with os.fdopen(fd, "rb") as stream:
        before = os.fstat(stream.fileno())
        if not stat.S_ISREG(before.st_mode):
            fail("expected regular artifact file")
        data = stream.read()
        after = os.fstat(stream.fileno())
        if (before.st_ino, before.st_size, before.st_mtime_ns, before.st_ctime_ns) != (
            after.st_ino,
            after.st_size,
            after.st_mtime_ns,
            after.st_ctime_ns,
        ):
            fail("artifact changed during read")
        return data


def json_file(path):
    return decode(regular(path))


def sha(data):
    return hashlib.sha256(data).hexdigest()


def file_sha(path):
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
    with os.fdopen(fd, "rb") as stream:
        before = os.fstat(stream.fileno())
        if not stat.S_ISREG(before.st_mode):
            fail("expected regular artifact file")
        result = hashlib.file_digest(stream, "sha256").hexdigest()
        after = os.fstat(stream.fileno())
        if (before.st_size, before.st_mtime_ns, before.st_ctime_ns) != (
            after.st_size,
            after.st_mtime_ns,
            after.st_ctime_ns,
        ):
            fail("artifact changed during hashing")
        return result


def write_json(path, value):
    with path.open("x") as stream:
        json.dump(value, stream, indent=2)
        stream.write("\n")


def command(args, *, cwd=None, log=None, check=True, timeout=120, stdin=None):
    if args[0] == "git":
        args = ["git", "--no-replace-objects", *args[1:]]
    result = subprocess.run(
        args,
        cwd=cwd,
        input=stdin,
        text=True,
        stdout=log or subprocess.PIPE,
        stderr=subprocess.STDOUT if log else subprocess.PIPE,
        timeout=timeout,
        check=False,
    )
    if check and result.returncode:
        # Do not echo environment values or arbitrary container output here.
        fail(f"{args[0]} {args[1]} failed (exit {result.returncode}); inspect retained logs")
    return result


def snapshot(repo, source, work):
    if command(["git", "rev-parse", "HEAD"], cwd=repo).stdout.strip() != source:
        fail("checkout does not match requested immutable source")
    tree = {}
    for line in command(["git", "ls-tree", "-rz", source], cwd=repo).stdout.split("\0"):
        if not line:
            continue
        match = re.fullmatch(r"(100644|100755) blob ([0-9a-f]{40})\t([\s\S]+)", line)
        if not match:
            fail("source requires regular Git files, no links/submodules")
        mode, oid, name = match.groups()
        if (
            name.startswith("/")
            or "\\" in name
            or any(p in ("", ".", "..") for p in name.split("/"))
        ):
            fail("unsafe source archive path")
        tree[name] = (mode, oid)
    archive = work / "source.tar"
    command(
        [
            "git",
            "-c",
            "core.attributesFile=/dev/null",
            "archive",
            "--format=tar",
            f"--output={archive}",
            source,
        ],
        cwd=repo,
    )
    destination = work / "source"
    destination.mkdir()
    seen = set()
    with tarfile.open(archive, "r:") as tar:
        for member in tar:
            if member.isdir():
                continue
            if not member.isfile() or member.name not in tree or member.name in seen:
                fail("unexpected source archive member")
            seen.add(member.name)
            extracted = tar.extractfile(member)
            if extracted is None:
                fail("unexpected source archive member")
            data = extracted.read()
            mode, oid = tree[member.name]
            if hashlib.sha1(f"blob {len(data)}\0".encode() + data).hexdigest() != oid:
                fail("source archive changed Git object bytes")
            path = destination / member.name
            path.parent.mkdir(parents=True, exist_ok=True)
            with path.open("xb") as stream:
                stream.write(data)
            path.chmod(0o755 if mode == "100755" else 0o644)
    if seen != set(tree):
        fail("source archive omitted tracked files")
    return destination


def absent(result, kind, name):
    # A broken daemon/permission error is uncertainty, not confirmed cleanup.
    text = result.stderr or ""
    return result.returncode != 0 and bool(
        re.search(
            rf"No such (?:container|object|image|network):?\s*{re.escape(name)}"
            rf"|network {re.escape(name)} not found",
            text,
            re.IGNORECASE,
        )
    )


def remove_owned(kind, name, label):
    found = command(["docker", kind, "inspect", name], check=False)
    if absent(found, kind, name):
        return {"kind": kind, "name": name, "removalExit": 0, "absent": True}
    if found.returncode:
        return {"kind": kind, "name": name, "removalExit": None, "absent": False}
    obj = decode(found.stdout)[0]
    labels = (
        obj.get("Config", {}).get("Labels", {}) if kind == "container" else obj.get("Labels", {})
    )
    if labels.get("openconditions.qualification") != label:
        return {"kind": kind, "name": name, "removalExit": None, "absent": False}
    args = ["docker", kind, "rm", *(["-f", "-v"] if kind == "container" else []), name]
    removed = command(args, check=False)
    missing = command(["docker", kind, "inspect", name], check=False)
    return {
        "kind": kind,
        "name": name,
        "removalExit": removed.returncode,
        "absent": absent(missing, kind, name),
    }
