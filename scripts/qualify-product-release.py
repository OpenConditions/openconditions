#!/usr/bin/env python3
"""Read-only A/B qualification; not host readiness or release approval."""

import argparse
import hashlib
import importlib.util
import os
import re
import subprocess
import tempfile
from datetime import UTC, datetime
from pathlib import Path

SPEC = importlib.util.spec_from_file_location(
    "native", Path(__file__).with_name("trusted-main-image-evidence.py")
)
assert SPEC is not None and SPEC.loader is not None
N = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(N)
require = N.require
TOOLS = Path(__file__).resolve().parent.parent


def git(repo, *args):
    return subprocess.check_output(["git", "--no-replace-objects", *args], cwd=repo)


def context(env):
    sha = env.get("GITHUB_SHA", "")
    require(
        env.get("GITHUB_ACTIONS") == "true"
        and env.get("GITHUB_REPOSITORY") == N.REPO
        and env.get("GITHUB_REPOSITORY_ID") == str(N.REPO_ID)
        and env.get("GITHUB_EVENT_NAME") == "workflow_dispatch"
        and env.get("GITHUB_REF") == "refs/heads/main"
        and env.get("GITHUB_WORKFLOW_REF")
        == N.REPO + "/.github/workflows/product-release.yml@refs/heads/main"
        and env.get("GITHUB_WORKFLOW_SHA") == sha
        and re.fullmatch(r"[a-f0-9]{40}", sha),
        "untrusted qualification context",
    )
    return sha


def history(api, omit=None):
    result = {}
    for endpoint in ["releases", "tags"]:
        items = []
        for page in range(1, 11):
            chunk = api.json(f"{N.PREFIX}/{endpoint}?per_page=100&page={page}")
            require(
                isinstance(chunk, list) and len(chunk) <= 100,
                "malformed version history",
            )
            items.extend(chunk)
            if len(chunk) < 100:
                break
        else:
            raise ValueError("version history exceeds bounded inventory")
        result[endpoint] = sorted(
            [
                item["tag_name"] if endpoint == "releases" else item["name"]
                for item in items
                if (item["tag_name"] if endpoint == "releases" else item["name"])
                != omit
            ]
        )
    require(result["tags"], "absent tag history")
    return result


def latest_push(api, source, *, discovery):
    """Read the current push inventory afresh for discovery and each qualification."""
    selected = api.json(
        f"{N.PREFIX}/actions/workflows/ci.yml/runs?head_sha={source}&event=push&per_page=100&page=1"
    )
    runs = selected.get("workflow_runs")
    require(
        (type(runs) is list if discovery else isinstance(runs, list))
        and len(runs) == selected.get("total_count")
        and 0 < len(runs) <= 100,
        "No complete exact-source CI inventory; wait for owning main CI"
        if discovery
        else "incomplete main run inventory",
    )
    require(
        all(
            x.get("head_sha") == source
            and x.get("event") == "push"
            and N.positive(x.get("id"))
            for x in runs
        ),
        "Wrong exact-source main producer inventory"
        if discovery
        else "wrong main run selection",
    )
    return max(runs, key=lambda x: x["id"])


def latest_manifest(api, source, run_id, attempt, clock):
    selected = latest_push(api, source, discovery=False)
    require(selected["id"] == run_id, "B run is not latest exact-source push")
    producer, jobs = N.inspect_run(api, source, run_id, attempt, clock(), True)
    require(producer["event"] == "push", "B must be a completed main push")
    return {
        "source": source,
        "producer": producer,
        "coverage": [
            {
                k: job[k]
                for k in [
                    "id",
                    "name",
                    "run_id",
                    "head_sha",
                    "status",
                    "conclusion",
                    "started_at",
                    "completed_at",
                ]
            }
            for job in jobs.values()
        ],
    }


def policy(repo, tool_source, image_source, *, diagnostic="trusted checkout changed"):
    # Tools execute only from the owning workflow's immutable main checkout.
    # A's passive Git bytes are checked by the metadata/context comparator, not
    # by requiring every historic process helper to equal today's implementation.
    require(
        git(repo, "rev-parse", "HEAD").decode().strip() == tool_source
        and not git(repo, "status", "--porcelain").strip(),
        diagnostic,
    )


def artifact_references(native):
    """Every artifact of image source A that the release evidence rests on."""
    return [
        native["candidateArtifact"],
        *native["imageArtifacts"].values(),
        native["integrationArtifact"],
    ]


def producer_inputs(native, version, image_source, run_id, attempt):
    """The candidate `docs/release-notes/<version>.json` that preparation commits."""
    return {
        "schemaVersion": 1,
        "version": version,
        "imageSourceSha": image_source,
        "producer": {
            "workflowFile": N.WORKFLOW,
            "runId": run_id,
            "runAttempt": attempt,
        },
        "images": native["images"],
        "integrations": native["integrations"],
        "acceptance": native["acceptance"],
    }


def snapshot_image_artifacts(api, native, source, run_id):
    snapshots = {}
    for ref in artifact_references(native):
        fresh = api.json(f"{N.PREFIX}/actions/artifacts/{ref['id']}")
        require(
            all(
                fresh.get(key) == ref[value]
                for key, value in [
                    ("digest", "digest"),
                    ("size_in_bytes", "sizeBytes"),
                    ("expires_at", "expiresAt"),
                    ("created_at", "createdAt"),
                    ("name", "name"),
                ]
            )
            and fresh.get("expired") is False
            and fresh.get("workflow_run", {}).get("head_sha") == source
            and fresh["workflow_run"].get("id") == run_id,
            "A artifact identity changed",
        )
        snapshots[ref["id"]] = fresh
    return snapshots


def owning_checkout(repo):
    require(
        git(repo, "remote", "get-url", "origin").decode().strip()
        in [
            "https://github.com/OpenConditions/openconditions.git",
            "https://github.com/OpenConditions/openconditions",
            "git@github.com:OpenConditions/openconditions.git",
        ],
        "wrong checkout origin",
    )


def qualify(
    api,
    repo,
    tool_source,
    image_source,
    manifest_source,
    image_run,
    image_attempt,
    manifest_run,
    manifest_attempt,
    version,
    *,
    clock=None,
    image_directory=None,
    resume=False,
):
    native_now = None if clock is None else clock()
    clock = clock or (lambda: datetime.now(UTC))
    require(
        all(
            re.fullmatch(r"[a-f0-9]{40}", value)
            for value in [tool_source, image_source, manifest_source]
        ),
        "immutable sources required",
    )
    owning_checkout(repo)
    for ancestor, descendant in [
        (image_source, manifest_source),
        (manifest_source, tool_source),
    ]:
        subprocess.run(
            [
                "git",
                "--no-replace-objects",
                "merge-base",
                "--is-ancestor",
                ancestor,
                descendant,
            ],
            cwd=repo,
            check=True,
            capture_output=True,
        )
    policy(repo, tool_source, image_source)
    main = api.json(N.PREFIX + "/git/ref/heads/main")
    require(
        main.get("object", {}).get("sha") == tool_source,
        "trusted main advanced before qualification",
    )
    native = N.validate(
        api,
        image_source,
        image_run,
        image_attempt,
        now=native_now,
        directory=image_directory,
    )
    artifact_before = snapshot_image_artifacts(api, native, image_source, image_run)
    b = latest_manifest(api, manifest_source, manifest_run, manifest_attempt, clock)
    require(
        b["producer"]["workflowSourceBlobSha"]
        == hashlib.sha1(
            b"blob "
            + str(len(git(repo, "show", f"{manifest_source}:{N.WORKFLOW}"))).encode()
            + b"\0"
            + git(repo, "show", f"{manifest_source}:{N.WORKFLOW}")
        ).hexdigest(),
        "B workflow API/source mismatch",
    )
    omit = "v" + version if resume else None
    versions = history(api, omit)
    candidate = producer_inputs(native, version, image_source, image_run, image_attempt)
    with tempfile.TemporaryDirectory(prefix="oc-product-inputs-") as temporary:
        inputs = Path(temporary) / "inputs.json"
        inputs.write_bytes(
            N.canonical(
                {
                    "repo": str(repo),
                    "imageSource": image_source,
                    "releaseSource": manifest_source,
                    "version": version,
                    "producerInputs": candidate,
                    "history": versions["tags"] + versions["releases"],
                }
            )
        )
        result = subprocess.run(
            ["node", str(TOOLS / "scripts/qualify-product-inputs.mjs"), str(inputs)],
            cwd=repo,
            capture_output=True,
            timeout=900,
            check=False,
        )
        require(
            result.returncode == 0,
            "A/B metadata or effective-context validation failed: "
            + result.stderr.decode(errors="replace")[-8000:],
        )
        proof = N.Q.decode(result.stdout)
    require(
        proof["contexts"] != "NOT_CHECKED" and proof["contexts"]["equal"] is True,
        "context proof unavailable",
    )
    require(
        proof["imageSource"] == image_source
        and proof["releaseSource"] == manifest_source
        and proof["candidate"] == candidate,
        "input proof identity mismatch",
    )
    # Native B/main/history/artifact rereads are independent of candidate data.
    require(
        latest_manifest(api, manifest_source, manifest_run, manifest_attempt, clock)
        == b,
        "B authority changed",
    )
    require(
        api.json(N.PREFIX + "/git/ref/heads/main") == main
        and history(api, omit) == versions,
        "main/history changed",
    )
    for ref in artifact_references(native):
        fresh = api.json(f"{N.PREFIX}/actions/artifacts/{ref['id']}")
        require(
            fresh == artifact_before[ref["id"]]
            and N.timestamp(ref["expiresAt"]) > clock(),
            "A artifact changed/expired at completion",
        )
    stable_a, _ = N.inspect_run(
        api, image_source, image_run, image_attempt, clock(), True
    )
    require(stable_a == native["producer"], "A authority changed")
    policy(repo, tool_source, image_source)
    receipt = {
        "schemaVersion": 1,
        "kind": "OpenConditions product qualification only",
        "version": version,
        "imageSourceSha": image_source,
        "manifestSourceSha": manifest_source,
        "tagTargetSha": manifest_source,
        "imageEvidence": native,
        "manifestEvidence": b,
        "manifestSha256": {
            path: N.Q.sha(git(repo, "show", f"{manifest_source}:{path}"))
            for path in metadata_paths(version)
        },
        "contextProof": proof["contexts"],
        "historySha256": N.Q.sha(N.canonical(versions)),
        "eligibleUntil": native["eligibleUntil"],
        "releaseAuthority": False,
    }

    validate_receipt(receipt)
    return receipt


def metadata_paths(version):
    return [
        "extension.json",
        "deploy/compose/compose.yaml",
        "deploy/compose/compose.bundled.yaml",
        *[
            f"services/{name}/service.json"
            for name in ["ingest", "ingest-heavy", "contributions-api", "federation"]
        ],
        f"docs/release-notes/{version}.json",
        f"docs/release-notes/{version}.md",
    ]


def validate_receipt(value):
    require(
        set(value)
        == set(
            (
                "schemaVersion kind version imageSourceSha manifestSourceSha tagTargetSha "
                "imageEvidence manifestEvidence manifestSha256 contextProof historySha256 "
                "eligibleUntil releaseAuthority"
            ).split()
        ),
        "unknown/missing receipt fields",
    )
    hashes = value["manifestSha256"]
    require(
        isinstance(hashes, dict)
        and set(hashes) == set(metadata_paths(value["version"]))
        and all(isinstance(d, str) and re.fullmatch(r"[a-f0-9]{64}", d) for d in hashes.values()),
        "invalid or missing manifest hashes",
    )
    require(
        value["schemaVersion"] == 1
        and value["tagTargetSha"] == value["manifestSourceSha"]
        and value["imageEvidence"]["buildSourceSha"] == value["imageSourceSha"]
        and value["manifestEvidence"]["source"] == value["manifestSourceSha"]
        and value["contextProof"]["equal"] is True,
        "release proof identity mismatch",
    )


def final_fences(api, repo, q, source, clock, *, resume=False):
    policy(repo, source, q["imageSourceSha"])
    a = q["imageEvidence"]["producer"]
    b = q["manifestEvidence"]["producer"]
    require(
        api.json(N.PREFIX + "/git/ref/heads/main")["object"]["sha"]
        == source
        == q["manifestSourceSha"],
        "main advanced",
    )
    require(
        latest_manifest(api, source, b["runId"], b["runAttempt"], clock)
        == q["manifestEvidence"],
        "B changed",
    )
    require(
        N.inspect_run(
            api, q["imageSourceSha"], a["runId"], a["runAttempt"], clock(), True
        )[0]
        == a,
        "A changed",
    )
    snapshot_image_artifacts(api, q["imageEvidence"], q["imageSourceSha"], a["runId"])
    require(N.timestamp(q["eligibleUntil"]) > clock(), "release evidence expired")
    require(
        N.Q.sha(N.canonical(history(api, "v" + q["version"] if resume else None)))
        == q["historySha256"],
        "release history changed",
    )
    require(
        all(
            N.Q.sha(git(repo, "show", f"{source}:{path}")) == digest
            for path, digest in q["manifestSha256"].items()
        ),
        "manifest source changed",
    )


def main():
    tool_source = context(os.environ)  # Reject context before reading credentials.
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ["image-source", "manifest-source", "version"]:
        parser.add_argument("--" + name, required=True)
    for name in ["image-run", "image-attempt", "manifest-run", "manifest-attempt"]:
        parser.add_argument("--" + name, type=int, required=True)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    require(
        not args.output.exists() and not args.output.is_symlink(), "output must be new"
    )
    result = qualify(
        N.Github(os.environ.get("GH_TOKEN", "")),
        Path.cwd(),
        tool_source,
        args.image_source,
        args.manifest_source,
        args.image_run,
        args.image_attempt,
        args.manifest_run,
        args.manifest_attempt,
        args.version,
    )
    with args.output.open("xb") as stream:
        stream.write(N.canonical(result))


if __name__ == "__main__":
    try:
        main()
    except Exception as error:
        print(
            str(error)
            if isinstance(error, ValueError)
            else "Product qualification failed",
            file=__import__("sys").stderr,
        )
        raise SystemExit(1) from None
