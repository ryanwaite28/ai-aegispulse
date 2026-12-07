"""The promotion record (ADR-0026, PROJECT.md §9.2): the digest set dev verified for one commit.

ci/release-record.sh signs the record with the project key and stores it per commit; ci/deploy.sh prod deploys only
what a record with a valid signature names. This module is the unsigned part: building the record from the dev deploy's
release file and the markers the three dev verification jobs leave, and checking a record before its digests are used.

    python3 ci/lib/release_record.py build <deploy-release.json> <marker-dir> <out.json>
    python3 ci/lib/release_record.py digests <record.json> <out-dir>
Env: CI_COMMIT_SHA (required), CI_PIPELINE_ID, CI_REGISTRY_IMAGE (when set, the record's registry must equal it).
Exit: 0 ok · 1 invalid input or record · 2 dev verification incomplete (a marker is missing): nothing is recorded.
"""

from __future__ import annotations

import json
import os
import re
import sys
from collections.abc import Mapping
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parents[2]
KIND = "aegispulse-release"
CHECKS = ("smoke", "netpol", "zap")  # the dev verification a promotion requires
DIGEST = re.compile(r"sha256:[0-9a-f]{64}")
SHA = re.compile(r"[0-9a-f]{40}")
NAME = re.compile(r"[a-z][a-z-]*")


class RecordError(Exception):
    pass


class IncompleteError(Exception):
    pass


def image_names(path: Path) -> list[str]:
    names = []
    for line in path.read_text().splitlines():
        if line.strip() and not line.startswith("#"):
            names.append(line.split("\t")[0])
    return names


def read_markers(directory: Path, sha: str) -> dict[str, str]:
    """Check name -> id of the job that passed it, for this commit. A marker of another commit counts as missing."""
    found: dict[str, str] = {}
    for check in CHECKS:
        marker = directory / check
        if not marker.is_file():
            continue
        parts = marker.read_text().split()
        if len(parts) == 2 and parts[0] == sha and parts[1].isdigit():
            found[check] = parts[1]
    missing = [check for check in CHECKS if check not in found]
    if missing:
        raise IncompleteError(f"dev verification incomplete for {sha[:8]}: no pass recorded for {', '.join(missing)}")
    return found


def _images(value: Any, names: list[str]) -> dict[str, str]:
    if not isinstance(value, dict):
        raise RecordError("images is not a mapping")
    if sorted(value) != sorted(names):
        odd = sorted(set(value) ^ set(names))
        raise RecordError(f"images do not match ci/images.tsv (differs in: {', '.join(map(str, odd))})")
    for name, digest in value.items():
        if not NAME.fullmatch(str(name)) or not isinstance(digest, str) or not DIGEST.fullmatch(digest):
            raise RecordError(f"malformed image entry {name}")
    return {str(name): str(digest) for name, digest in sorted(value.items())}


def build(
    deploy: Mapping[str, Any], sha: str, pipeline: str, verified: Mapping[str, str], names: list[str]
) -> dict[str, Any]:
    if not SHA.fullmatch(sha):
        raise RecordError("the commit id is not a full SHA")
    if deploy.get("env") != "dev":
        raise RecordError(f"the release file is for {deploy.get('env')}, not dev")
    short = str(deploy.get("sha", ""))
    if len(short) < 7 or not sha.startswith(short):
        raise RecordError(f"the release file is for commit {short}, not {sha[:8]}")
    registry = deploy.get("registry")
    if not isinstance(registry, str) or not registry:
        raise RecordError("the release file names no registry")
    return {
        "kind": KIND,
        "version": 1,
        "env": "dev",
        "sha": sha,
        "pipeline": pipeline,
        "verified": {check: verified[check] for check in CHECKS},
        "registry": registry,
        "images": _images(deploy.get("images"), names),
    }


def validate(record: Any, sha: str, names: list[str], registry: str | None = None) -> dict[str, str]:
    """The record's digests, after every claim a promotion relies on has been checked. The signature is checked by
    the caller (cosign) before this is called."""
    if not isinstance(record, dict) or record.get("kind") != KIND or record.get("version") != 1:
        raise RecordError("not a promotion record")
    if record.get("env") != "dev":
        raise RecordError("the record is not a dev verification")
    if record.get("sha") != sha:
        raise RecordError(f"the record is for commit {str(record.get('sha'))[:8]}, not {sha[:8]}")
    verified = record.get("verified")
    if not isinstance(verified, dict) or any(not str(verified.get(check, "")).isdigit() for check in CHECKS):
        raise RecordError("the record does not show all of: " + ", ".join(CHECKS))
    if not isinstance(record.get("registry"), str) or not record["registry"]:
        raise RecordError("the record names no registry")
    if registry and record["registry"] != registry:
        raise RecordError("the record is for another registry")
    return _images(record.get("images"), names)


def main(argv: list[str], environ: Mapping[str, str] = os.environ) -> int:
    sha = environ.get("CI_COMMIT_SHA", "")
    names = image_names(ROOT / "ci" / "images.tsv")
    try:
        if len(argv) == 4 and argv[0] == "build":
            deploy = json.loads(Path(argv[1]).read_text())
            verified = read_markers(Path(argv[2]), sha)
            record = build(deploy, sha, environ.get("CI_PIPELINE_ID", ""), verified, names)
            Path(argv[3]).write_text(json.dumps(record, indent=2, sort_keys=True) + "\n")
            print(f"release-record: {sha[:8]}: {len(record['images'])} images, verified by jobs {record['verified']}")
            return 0
        if len(argv) == 3 and argv[0] == "digests":
            record = json.loads(Path(argv[1]).read_text())
            images = validate(record, sha, names, environ.get("CI_REGISTRY_IMAGE") or None)
            out = Path(argv[2])
            out.mkdir(parents=True, exist_ok=True)
            for name, digest in images.items():
                (out / name).write_text(digest + "\n")
            print(f"release-record: {sha[:8]}: {len(images)} digests from dev pipeline {record.get('pipeline')}")
            return 0
    except IncompleteError as error:
        print(f"release-record: {error}", file=sys.stderr)
        return 2
    except (RecordError, OSError, ValueError) as error:
        print(f"release-record: {error}", file=sys.stderr)
        return 1
    print(__doc__, file=sys.stderr)
    return 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
