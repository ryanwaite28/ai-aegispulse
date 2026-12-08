"""The promotion record (ADR-0026): what is recorded after dev verification and what a prod deploy accepts."""

from __future__ import annotations

import importlib.util
import json
import sys
from pathlib import Path
from typing import Any

import pytest

_spec = importlib.util.spec_from_file_location("release_record", Path(__file__).with_name("release_record.py"))
assert _spec is not None
assert _spec.loader is not None
rr = importlib.util.module_from_spec(_spec)
sys.modules["release_record"] = rr
_spec.loader.exec_module(rr)

SHA = "a1" * 20
OTHER = "b2" * 20
NAMES = ["gateway", "risk-scoring"]
REGISTRY = "registry.example.test/apps/aegispulse"
DEPLOY = {
    "env": "dev",
    "sha": SHA[:8],
    "registry": REGISTRY,
    "images": {"gateway": "sha256:" + "0" * 64, "risk-scoring": "sha256:" + "1" * 64},
}
VERIFIED = {"smoke": "11", "netpol": "12", "zap": "13"}


def record(**changes: Any) -> dict[str, Any]:
    out: dict[str, Any] = rr.build(DEPLOY, SHA, "170", VERIFIED, NAMES)
    out.update(changes)
    return out


def markers(directory: Path, sha: str = SHA, skip: str = "") -> Path:
    directory.mkdir(parents=True, exist_ok=True)
    for index, check in enumerate(rr.CHECKS):
        if check != skip:
            (directory / check).write_text(f"{sha} {index + 11}\n")
    return directory


def test_a_built_record_validates_and_returns_the_dev_digests() -> None:
    built = record()
    assert built["sha"] == SHA
    assert built["verified"] == VERIFIED
    assert rr.validate(built, SHA, NAMES, REGISTRY) == DEPLOY["images"]


def test_markers_must_all_be_present_for_this_commit(tmp_path: Path) -> None:
    assert rr.read_markers(markers(tmp_path / "ok"), SHA) == VERIFIED
    no_zap = markers(tmp_path / "nozap", skip="zap")
    with pytest.raises(rr.IncompleteError, match="zap"):
        rr.read_markers(no_zap, SHA)
    other_commit = markers(tmp_path / "old", sha=OTHER)  # another commit's passes do not count
    with pytest.raises(rr.IncompleteError, match="smoke, netpol, zap"):
        rr.read_markers(other_commit, SHA)
    missing = tmp_path / "missing"
    with pytest.raises(rr.IncompleteError):
        rr.read_markers(missing, SHA)


@pytest.mark.parametrize(
    ("deploy", "message"),
    [
        (DEPLOY | {"env": "prod"}, "not dev"),
        (DEPLOY | {"sha": OTHER[:8]}, "is for commit"),
        (DEPLOY | {"sha": ""}, "is for commit"),
        (DEPLOY | {"registry": ""}, "no registry"),
        (DEPLOY | {"images": {"gateway": "sha256:" + "0" * 64}}, "risk-scoring"),
        (DEPLOY | {"images": DEPLOY["images"] | {"extra": "sha256:" + "2" * 64}}, "extra"),  # type: ignore[operator]
        (DEPLOY | {"images": {"gateway": "latest", "risk-scoring": "sha256:" + "1" * 64}}, "malformed"),
    ],
)
def test_build_refuses_a_release_file_that_is_not_this_commits_dev_release(
    deploy: dict[str, Any], message: str
) -> None:
    with pytest.raises(rr.RecordError, match=message):
        rr.build(deploy, SHA, "170", VERIFIED, NAMES)


@pytest.mark.parametrize(
    ("changes", "message"),
    [
        ({"kind": "something"}, "not a promotion record"),
        ({"version": 2}, "not a promotion record"),
        ({"env": "prod"}, "not a dev verification"),
        ({"sha": OTHER}, "is for commit"),
        ({"verified": {"smoke": "11", "netpol": "12"}}, "does not show all"),
        ({"verified": {"smoke": "11", "netpol": "12", "zap": ""}}, "does not show all"),
        ({"registry": "other.example.test/x"}, "another registry"),
        ({"images": {"gateway": "sha256:" + "0" * 64}}, "do not match"),
        ({"images": {"gateway": "sha256:zz", "risk-scoring": "sha256:" + "1" * 64}}, "malformed"),
    ],
)
def test_validate_refuses_every_claim_that_does_not_hold(changes: dict[str, Any], message: str) -> None:
    changed = record(**changes)
    with pytest.raises(rr.RecordError, match=message):
        rr.validate(changed, SHA, NAMES, REGISTRY)


def test_validate_refuses_things_that_are_not_records() -> None:
    samples: list[Any] = [None, [], "x", {}]
    for junk in samples:
        with pytest.raises(rr.RecordError):
            rr.validate(junk, SHA, NAMES)


def test_cli_build_then_digests(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    names = rr.image_names(rr.ROOT / "ci" / "images.tsv")
    deploy = DEPLOY | {"images": {name: "sha256:" + f"{index:064x}" for index, name in enumerate(names)}}
    (tmp_path / "latest.json").write_text(json.dumps(deploy))
    env = {"CI_COMMIT_SHA": SHA, "CI_PIPELINE_ID": "170", "CI_REGISTRY_IMAGE": REGISTRY}
    out = tmp_path / "dev.json"
    incomplete = markers(tmp_path / "incomplete", skip="smoke")
    assert rr.main(["build", str(tmp_path / "latest.json"), str(incomplete), str(out)], env) == 2
    assert not out.exists()  # nothing is recorded for an unverified commit
    assert rr.main(["build", str(tmp_path / "latest.json"), str(markers(tmp_path / "m")), str(out)], env) == 0
    assert rr.main(["digests", str(out), str(tmp_path / "digests")], env) == 0
    assert sorted(p.name for p in (tmp_path / "digests").iterdir()) == sorted(names)
    assert (tmp_path / "digests" / names[0]).read_text().strip() == deploy["images"][names[0]]
    assert rr.main(["digests", str(out), str(tmp_path / "d2")], env | {"CI_COMMIT_SHA": OTHER}) == 1
    assert rr.main(["digests", str(out), str(tmp_path / "d3")], env | {"CI_REGISTRY_IMAGE": "elsewhere/x"}) == 1
    assert rr.main(["digests", str(tmp_path / "nothing.json"), str(tmp_path / "d4")], env) == 1
    assert rr.main(["bogus"], env) == 1
