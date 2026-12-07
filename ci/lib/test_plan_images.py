"""Phase 10c image planner: content keys, reuse decisions, fallbacks, and the input manifest against the real repo."""

import importlib.util
import sys
from collections.abc import Callable
from pathlib import Path
from typing import Any

import pytest

_spec = importlib.util.spec_from_file_location("plan_images", Path(__file__).with_name("plan_images.py"))
assert _spec is not None
assert _spec.loader is not None
pi = importlib.util.module_from_spec(_spec)
sys.modules["plan_images"] = pi
_spec.loader.exec_module(pi)

ROOT = Path(__file__).resolve().parents[2]
IMG = pi.Image("gateway", "deploy/docker/node-service.Dockerfile", "SERVICE=gateway")
INPUTS = {"deploy/docker/node-service.Dockerfile": ["package.json", "gateway"]}


def ids(values: dict[str, str]) -> Callable[[list[str]], list[str]]:
    return lambda paths: [values[p] for p in paths]


BASE = {"deploy/docker/node-service.Dockerfile": "d1", "package.json": "p1", "gateway": "g1"}


def test_key_is_stable_and_changes_with_any_input() -> None:
    k = pi.content_key(IMG, INPUTS, ids(BASE))
    assert k == pi.content_key(IMG, INPUTS, ids(BASE))
    for path in BASE:
        assert pi.content_key(IMG, INPUTS, ids(BASE | {path: "changed"})) != k
    other = pi.Image("files", IMG.dockerfile, "SERVICE=files")
    assert pi.content_key(other, INPUTS, ids(BASE)) != k  # same family, different image
    assert pi.content_key(pi.Image("gateway", IMG.dockerfile, "SERVICE=gateway,X=1"), INPUTS, ids(BASE)) != k


def test_plan_reuses_found_builds_missing_and_rebuild_all_ignores_registry() -> None:
    seen: list[str] = []

    def lookup(name: str, tag: str) -> str | None:
        seen.append(tag)
        return "sha256:" + "a" * 64 if name == "gateway" else None

    two = [IMG, pi.Image("files", IMG.dockerfile, "SERVICE=files")]
    out = pi.plan(two, INPUTS, lookup, False, ids(BASE), log=lambda _m: None)
    assert out["gateway"].startswith("reuse sha256:" + "a" * 64)
    assert out["files"].startswith("build ")
    assert all(t.startswith("src-") for t in seen)
    forced = pi.plan(two, INPUTS, lookup, True, ids(BASE), log=lambda _m: None)
    assert all(d.startswith("build ") for d in forced.values())


def test_lookup_failure_builds_instead_of_guessing() -> None:
    def broken(_name: str, _tag: str) -> str | None:
        raise OSError("registry unreachable")

    out = pi.plan([IMG], INPUTS, broken, False, ids(BASE), log=lambda _m: None)
    assert out["gateway"].startswith("build ")


def test_missing_family_row_is_refused() -> None:
    with pytest.raises(ValueError, match="no row"):
        pi.plan([IMG], {}, lambda _n, _t: None, False, ids(BASE), log=lambda _m: None)


def test_repo_manifest_covers_every_image_and_every_path_exists_at_head() -> None:
    images = pi.read_images(ROOT / "ci" / "images.tsv")
    inputs = pi.read_inputs(ROOT / "ci" / "image-inputs.tsv")
    assert {i.dockerfile for i in images} <= set(inputs)
    for image in images:
        key = pi.content_key(image, inputs)  # raises if any listed path is missing at HEAD
        assert len(key) == 64


def test_registry_path_reports_lan_or_public() -> None:
    assert "LAN path" in pi.registry_path("r", lambda _h: "10.43.27.133")
    assert "Cloudflare" in pi.registry_path("r", lambda _h: "104.21.71.82")

    def fail(_h: str) -> str:
        raise OSError("nxdomain")

    assert "does not resolve" in pi.registry_path("r", fail)


def _ci_yaml() -> dict[str, Any]:
    import yaml

    class Loader(yaml.SafeLoader):
        pass

    Loader.add_constructor("!reference", lambda loader, node: loader.construct_sequence(node))  # type: ignore[arg-type]
    data: dict[str, Any] = yaml.load((ROOT / ".gitlab-ci.yml").read_text(), Loader=Loader)  # noqa: S506 (safe subclass)
    return data


def _covered(path: str, globs: list[str]) -> bool:
    import fnmatch

    probe = path if (ROOT / path).is_file() else f"{path}/x/y.ts"
    # GitLab's `**` also matches zero directories: `deploy/docker/**/*` covers `deploy/docker/x.Dockerfile`
    return any(fnmatch.fnmatch(probe, g) or fnmatch.fnmatch(probe, g.replace("/**/", "/")) for g in globs)


def test_ci_path_rules_cover_every_image_input_and_deploy_input() -> None:
    ci = _ci_yaml()
    images = ci[".paths"]["images"]
    deploy = ci[".paths"]["deploy"]
    inputs = pi.read_inputs(ROOT / "ci" / "image-inputs.tsv")
    for dockerfile, paths in inputs.items():
        for path in [dockerfile, *paths]:
            assert _covered(path, images), f"{path} missing from .paths.images in .gitlab-ci.yml"
    assert set(images) <= set(deploy), "every image input must also trigger the deploy"
    for job in ("plan:images", "build:images", "check:deploy-render", "deploy:dev"):
        rules = ci[job]["rules"]
        assert any("FULL_PIPELINE" in r.get("if", "") for r in rules), f"{job} has no full-run rule"


def test_reuse_only_names_every_image_that_would_need_a_build() -> None:
    decisions = {"gateway": "reuse sha256:aa k1", "files": "build k2", "cases": "build k3"}
    assert pi.to_build(decisions) == ["cases", "files"]
    assert pi.to_build({"gateway": "reuse sha256:aa k1"}) == []
