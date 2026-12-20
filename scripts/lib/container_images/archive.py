"""OCI image archive inspection and streaming blob-graph validation."""

from __future__ import annotations

import hashlib
import os
import re
import stat
import tarfile

from .common import DIGEST, PLATFORM, decode, fail, sha


def inspect_archive(archive, layout=None):
    """Validate the complete OCI blob graph without extracting any layer files."""
    fd = os.open(archive, os.O_RDONLY | os.O_NOFOLLOW)
    with os.fdopen(fd, "rb") as stream:
        if not stat.S_ISREG(os.fstat(stream.fileno()).st_mode):
            fail("expected regular archive")
        return inspect_stream(stream, layout)


def inspect_stream(stream, layout):
    before = os.fstat(stream.fileno())
    archive_hash = hashlib.file_digest(stream, "sha256").hexdigest()
    stream.seek(0)
    if layout:
        layout.mkdir()
    with tarfile.open(fileobj=stream, mode="r:") as tar:
        names = set()
        documents = {}
        blobs = {}
        for member in tar:
            name = member.name
            if name in names:
                fail("duplicate archive member")
            names.add(name)
            allowed = name in (
                "blobs",
                "blobs/",
                "blobs/sha256",
                "blobs/sha256/",
                "index.json",
                "oci-layout",
            )
            if not allowed and not re.fullmatch(r"blobs/sha256/[0-9a-f]{64}", name):
                fail("unexpected or unsafe archive member")
            if member.isdir():
                if name not in ("blobs", "blobs/", "blobs/sha256", "blobs/sha256/"):
                    fail("unexpected archive directory")
                continue
            if not member.isfile():
                fail("archive links/devices are forbidden")
            digest = hashlib.sha256()
            size = 0
            # JSON documents are small; layer contents are streamed, never unpacked.
            data = bytearray()
            sink = None
            if layout:
                path = layout / name
                path.parent.mkdir(parents=True, exist_ok=True)
                sink = path.open("xb")
            try:
                extracted = tar.extractfile(member)
                if extracted is None:
                    fail("unexpected archive member")
                with extracted as contents:
                    while block := contents.read(1024 * 1024):
                        digest.update(block)
                        size += len(block)
                        if size <= 4 * 1024 * 1024:
                            data.extend(block)
                        else:
                            data.clear()
                        if sink:
                            sink.write(block)
            finally:
                if sink:
                    sink.close()
            if size != member.size:
                fail("incomplete archive member")
            if name.startswith("blobs/"):
                if name != f"blobs/sha256/{digest.hexdigest()}":
                    fail("OCI blob digest mismatch")
                blobs[f"sha256:{digest.hexdigest()}"] = (size, bytes(data))
            else:
                documents[name] = bytes(data)
        if decode(documents.get("oci-layout", b"null")) != {"imageLayoutVersion": "1.0.0"}:
            fail("invalid OCI layout")
        index = decode(documents.get("index.json", b"null"))
        if (
            not isinstance(index, dict)
            or index.get("schemaVersion") != 2
            or len(index.get("manifests", [])) != 1
        ):
            fail("expected exactly one platform manifest")

        def blob(descriptor, *, document=False):
            if not isinstance(descriptor, dict) or not DIGEST.fullmatch(
                descriptor.get("digest", "")
            ):
                fail("invalid OCI descriptor digest")
            found = blobs.get(descriptor["digest"])
            if (
                not found
                or type(descriptor.get("size")) is not int
                or found[0] != descriptor["size"]
            ):
                fail("missing or incorrectly sized OCI blob")
            if document and not found[1]:
                fail("oversized OCI JSON document")
            return decode(found[1]) if document else None

        ref = index["manifests"][0]
        manifest = blob(ref, document=True)
        if (
            ref.get("mediaType") != "application/vnd.oci.image.manifest.v1+json"
            or manifest.get("schemaVersion") != 2
        ):
            fail("invalid platform manifest")
        config = blob(manifest["config"], document=True)
        if config.get("os") + "/" + config.get("architecture") != PLATFORM:
            fail("unqualified image platform")
        if ref.get("platform") and ref["platform"] != {
            "os": "linux",
            "architecture": "amd64",
        }:
            fail("inconsistent descriptor platform")
        layers = manifest.get("layers")
        if (
            not isinstance(layers, list)
            or not layers
            or len(config.get("rootfs", {}).get("diff_ids", [])) != len(layers)
        ):
            fail("missing image layers")
        for layer in layers:
            blob(layer)
        stream.seek(0)
        after_hash = hashlib.file_digest(stream, "sha256").hexdigest()
        after = os.fstat(stream.fileno())
        if archive_hash != after_hash or (
            before.st_size,
            before.st_mtime_ns,
            before.st_ctime_ns,
        ) != (after.st_size, after.st_mtime_ns, after.st_ctime_ns):
            fail("archive changed during validation")
        if set(blobs) != {
            ref["digest"],
            manifest["config"]["digest"],
            *(v["digest"] for v in layers),
        }:
            fail("unreferenced OCI blob")
        return {
            "archiveContentSha256": archive_hash,
            "ociIndexContentSha256": sha(documents["index.json"]),
            "platformManifestDigest": ref["digest"],
            "configDigest": manifest["config"]["digest"],
            "platform": PLATFORM,
            "registryAuthority": False,
            "diffIds": config["rootfs"]["diff_ids"],
            "title": config.get("config", {})
            .get("Labels", {})
            .get("org.opencontainers.image.title"),
        }
