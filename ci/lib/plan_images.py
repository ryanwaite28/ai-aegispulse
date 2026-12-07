"""Phase 10c (ADR-0022): decide, per image, whether to build or reuse an identical image already in the registry.

Content key = sha256 over the image name, its ci/images.tsv row, its Dockerfile family, and the git object ids at HEAD
of the Dockerfile and every input path from ci/image-inputs.tsv. If tag `src-<key>` exists in the registry, the image is
reused: its digest goes to the deploy without a build or an upload (Cloudflare 524 on large uploads, pipeline 94).
Otherwise ci/build.sh builds it and pushes both `<short sha>` and `src-<key>`.

    python3 ci/lib/plan_images.py            writes ci-out/plan/<name>: "reuse <digest> <key>" or "build <key>"
Env: CI_REGISTRY_IMAGE, CI_REGISTRY, CI_SERVER_URL, CI_JOB_TOKEN (GitLab predefined); REBUILD_ALL=1 builds everything
(scheduled pipeline: base-image tags move). PLAN_REUSE_ONLY=1 (main, v* tags) fails when any image would need a build.
Any lookup error falls back to "build" (never a wrong reuse).
"""

import base64
import hashlib
import ipaddress
import json
import os
import socket
import subprocess
import sys
import urllib.error
import urllib.parse
import urllib.request
from collections.abc import Callable, Mapping
from dataclasses import dataclass
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
USER_AGENT = "aegispulse-ci/1.0"  # Cloudflare rejects the default Python-urllib agent (error 1010)
MANIFEST_TYPES = ", ".join(
    [
        "application/vnd.oci.image.index.v1+json",
        "application/vnd.oci.image.manifest.v1+json",
        "application/vnd.docker.distribution.manifest.list.v2+json",
        "application/vnd.docker.distribution.manifest.v2+json",
    ]
)


@dataclass(frozen=True)
class Image:
    name: str
    dockerfile: str
    args: str


def read_images(path: Path) -> list[Image]:
    out = []
    for line in path.read_text().splitlines():
        if not line.strip() or line.startswith("#"):
            continue
        name, dockerfile, args = line.split("\t")
        out.append(Image(name, dockerfile, args))
    return out


def read_inputs(path: Path) -> dict[str, list[str]]:
    out: dict[str, list[str]] = {}
    for line in path.read_text().splitlines():
        if not line.strip() or line.startswith("#"):
            continue
        dockerfile, paths = line.split("\t")
        out[dockerfile] = paths.split()
    return out


ObjectIds = Callable[[list[str]], list[str]]


def git_object_ids(paths: list[str]) -> list[str]:
    """Object id at HEAD for each path (tree for directories, blob for files); a missing path is an error."""
    out = subprocess.run(  # noqa: S603 (fixed git command; paths come from the repo's own manifest)
        ["git", "rev-parse", *[f"HEAD:{p}" for p in paths]],  # noqa: S607
        cwd=ROOT,
        capture_output=True,
        text=True,
        check=True,
    )
    return out.stdout.split()


def content_key(image: Image, inputs: Mapping[str, list[str]], object_ids: ObjectIds = git_object_ids) -> str:
    paths = [image.dockerfile, *inputs[image.dockerfile]]
    ids = object_ids(paths)
    h = hashlib.sha256()
    for part in [image.name, image.dockerfile, image.args, *[f"{p}={i}" for p, i in zip(paths, ids, strict=True)]]:
        h.update(part.encode() + b"\0")
    return h.hexdigest()


Lookup = Callable[[str, str], str | None]  # (image name, tag) -> digest or None


def registry_lookup(environ: Mapping[str, str]) -> Lookup:
    registry = environ["CI_REGISTRY"]
    repo = environ["CI_REGISTRY_IMAGE"].removeprefix(registry + "/")
    basic = base64.b64encode(f"gitlab-ci-token:{environ['CI_JOB_TOKEN']}".encode()).decode()

    def lookup(name: str, tag: str) -> str | None:
        scope = f"repository:{repo}/{name}:pull"
        query = urllib.parse.urlencode({"service": "container_registry", "scope": scope})
        auth = urllib.request.Request(  # noqa: S310 (GitLab's own https URL)
            f"{environ['CI_SERVER_URL']}/jwt/auth?{query}",
            headers={"Authorization": f"Basic {basic}", "User-Agent": USER_AGENT},
        )
        with urllib.request.urlopen(auth, timeout=20) as resp:  # noqa: S310
            token = json.load(resp)["token"]
        head = urllib.request.Request(
            f"https://{registry}/v2/{repo}/{name}/manifests/{tag}",
            method="HEAD",
            headers={"Authorization": f"Bearer {token}", "Accept": MANIFEST_TYPES, "User-Agent": USER_AGENT},
        )
        try:
            with urllib.request.urlopen(head, timeout=20) as resp:  # noqa: S310
                digest = resp.headers.get("Docker-Content-Digest")
        except urllib.error.HTTPError as err:
            if err.code == 404:
                return None
            raise
        return str(digest) if digest else None

    return lookup


def plan(
    images: list[Image],
    inputs: Mapping[str, list[str]],
    lookup: Lookup,
    rebuild_all: bool,
    object_ids: ObjectIds = git_object_ids,
    log: Callable[[str], None] = print,
) -> dict[str, str]:
    missing = sorted({i.dockerfile for i in images} - set(inputs))
    if missing:
        raise ValueError(f"ci/image-inputs.tsv has no row for {missing}")
    decisions: dict[str, str] = {}
    for image in images:
        key = content_key(image, inputs, object_ids)
        digest = None
        if not rebuild_all:
            try:
                digest = lookup(image.name, f"src-{key}")
            except (OSError, ValueError, KeyError) as err:  # network/registry trouble: build rather than guess
                log(f"plan: {image.name}: lookup failed ({type(err).__name__}); will build")
        decisions[image.name] = f"reuse {digest} {key}" if digest else f"build {key}"
        log(f"plan: {image.name}: {'reuse ' + digest[:19] if digest else 'build'} (src-{key[:12]})")
    return decisions


def to_build(decisions: Mapping[str, str]) -> list[str]:
    """Images the plan would build (on the release line that is an error: nothing is built there)."""
    return sorted(name for name, decision in decisions.items() if not decision.startswith("reuse "))


def registry_path(host: str, resolve: Callable[[str], str] = socket.gethostbyname) -> str:
    """ADR-0023 evidence: the path this job reaches the registry by (LAN = private address, CoreDNS override)."""
    try:
        addr = resolve(host)
    except OSError as err:
        return f"{host} does not resolve ({type(err).__name__})"
    lan = ipaddress.ip_address(addr).is_private
    return f"{host} -> {addr} ({'LAN path, ADR-0023' if lan else 'public path via Cloudflare'})"


def main(environ: Mapping[str, str] = os.environ) -> int:
    images = read_images(ROOT / "ci" / "images.tsv")
    inputs = read_inputs(ROOT / "ci" / "image-inputs.tsv")
    if environ.get("CI_REGISTRY"):
        print("plan: registry " + registry_path(environ["CI_REGISTRY"]))
    rebuild_all = environ.get("REBUILD_ALL") == "1"
    if rebuild_all:
        print("plan: REBUILD_ALL=1, every image is built")
    if all(environ.get(k) for k in ("CI_REGISTRY", "CI_REGISTRY_IMAGE", "CI_SERVER_URL", "CI_JOB_TOKEN")):
        lookup = registry_lookup(environ)
    else:  # outside CI (no registry credentials): plan everything as a build
        print("plan: no CI registry environment; every image is built")

        def lookup(_name: str, _tag: str) -> str | None:
            return None

    decisions = plan(images, inputs, lookup, rebuild_all)
    out = ROOT / "ci-out" / "plan"
    out.mkdir(parents=True, exist_ok=True)
    digests = ROOT / "ci-out" / "digests"
    digests.mkdir(parents=True, exist_ok=True)
    for name, decision in decisions.items():
        (out / name).write_text(decision + "\n")
        if decision.startswith("reuse "):  # the deploy can use these even when the build matrix is skipped (10c)
            (digests / name).write_text(decision.split()[1] + "\n")
    reused = sum(d.startswith("reuse") for d in decisions.values())
    print(f"plan: {reused} reused, {len(decisions) - reused} to build")
    missing = to_build(decisions) if environ.get("PLAN_REUSE_ONLY") == "1" else []
    if missing:
        # The release line (main, v* tags) never builds: an image missing here was never built for this commit.
        print(f"plan: PLAN_REUSE_ONLY=1 and no image in the registry for: {', '.join(missing)}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
