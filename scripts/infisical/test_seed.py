"""MB-06 seeder logic, without touching Infisical: catalog validity, idempotent planning, generators, prod guard."""

import base64
import importlib.util
import sys
from pathlib import Path

import pytest

_spec = importlib.util.spec_from_file_location("seed", Path(__file__).with_name("seed.py"))
assert _spec is not None
assert _spec.loader is not None
seed = importlib.util.module_from_spec(_spec)
sys.modules["seed"] = seed
_spec.loader.exec_module(seed)


def test_catalog_is_valid_and_covers_every_runtime() -> None:
    folders = seed.load_catalog()
    for runtime in (
        "gateway",
        "ingestion",
        "files",
        "events",
        "registry",
        "cases",
        "risk-scoring",
        "sensitivity-scanner",
        "doc-extraction",
        "data-intel",
        "orchestrator",
        "scheduler-trigger",
    ):
        assert "SERVICE_CLIENT_SECRET" in folders[runtime]
    assert folders["registry"]["JWT_SIGNING_KEY_CURRENT_PEM"] == "rsa2048-pem"


def test_plan_never_overwrites_and_defers_reference_and_external() -> None:
    keys = {"A": "hex24", "B": "hex32", "URL": "reference", "TOKEN": "external"}
    plan = seed.plan_folder("x", keys, existing={"A"})
    assert plan.present == ["A"]
    assert plan.to_generate == {"B": "hex32"}
    assert set(plan.deferred) == {"URL", "TOKEN"}
    assert seed.plan_folder("x", keys, existing=set(keys)).to_generate == {}


def test_generators_produce_well_formed_values() -> None:
    assert len(seed.GENERATORS["hex24"]()) == 48
    assert len(base64.b64decode(seed.GENERATORS["b64-32"]())) == 32
    keyfile = seed.GENERATORS["mongo-keyfile"]()
    assert 6 <= len(keyfile) <= 1024
    assert seed.GENERATORS["rsa2048-pem"]().startswith("-----BEGIN PRIVATE KEY-----")
    assert seed.GENERATORS["hex24"]() != seed.GENERATORS["hex24"]()


def test_refuses_without_token(monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]) -> None:
    monkeypatch.delenv("INFISICAL_TOKEN", raising=False)
    assert seed.main(["--env", "dev", "--dry-run"]) == 2
    assert "INFISICAL_TOKEN" in capsys.readouterr().err


def test_prod_requires_typed_confirmation(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("INFISICAL_TOKEN", "test-only-not-a-token")
    monkeypatch.setattr("builtins.input", lambda _prompt: "yes")
    assert seed.main(["--env", "prod"]) == 1  # refused before any CLI call


def test_every_reference_key_has_a_template_with_real_targets() -> None:
    assert seed.reference_errors(seed.load_catalog(), seed.load_references()) == []


def test_reference_errors_catch_missing_and_dangling_templates() -> None:
    folders = {"a": {"URL": "reference", "PW": "hex24"}, "b": {"X": "reference"}}
    refs = {"a": {"URL": "${<env>.a.NOPE}"}, "b": {"X": "${<env>.a.URL}"}, "c": {"Y": "${<env>.a.PW}"}}
    errors = seed.reference_errors(folders, refs)
    assert any("a/URL: target a/NOPE" in e for e in errors)
    assert any("b/X: target a/URL is itself a reference" in e for e in errors)
    assert any("c/Y: template for a key that is not a reference" in e for e in errors)


def test_compose_references_per_environment() -> None:
    refs = seed.load_references()
    broker = "rabbitmq.rabbitmq.svc.cluster.local:5672"
    dev = seed.compose_references("dev", broker, refs["ingestion"])
    prod = seed.compose_references("prod", broker, refs["ingestion"])
    assert dev["AMQP_URL"] == (
        "amqp://svc_ingestion-dev:${dev.rabbitmq.RABBITMQ_PASSWORD_INGESTION}@" + broker + "/aegispulse-dev"
    )
    assert prod["AMQP_URL"] == (
        "amqp://svc_ingestion:${prod.rabbitmq.RABBITMQ_PASSWORD_INGESTION}@" + broker + "/aegispulse-prod"
    )
    assert dev["PG_PASSWORD"] == "${dev.postgres.PG_SVC_PASSWORD_INGESTION}"
    for env, values in (("dev", dev), ("prod", prod)):
        other = "prod" if env == "dev" else "dev"
        assert all(f"${{{other}." not in v and f"aegispulse-{other}" not in v for v in values.values())
    registry = seed.compose_references("prod", broker, refs["registry"])
    assert registry["SERVICE_CLIENT_SECRET_DOC_EXTRACTION"] == "${prod.doc-extraction.SERVICE_CLIENT_SECRET}"


def test_references_need_a_valid_broker_host(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("INFISICAL_TOKEN", "x")
    assert seed.main(["--env", "dev", "--dry-run", "--references"]) == 2
    with pytest.raises(ValueError, match="host:port"):
        seed.compose_references("dev", "not a host", {"K": "${<env>.a.B}"})


def test_rotation_targets_only_generated_keys() -> None:
    folders = seed.load_catalog()
    assert seed.rotation_target(folders, "postgres/PG_SVC_PASSWORD_FILES") == (
        "postgres",
        "PG_SVC_PASSWORD_FILES",
        "hex24",
    )
    with pytest.raises(ValueError, match="only generated keys"):
        seed.rotation_target(folders, "ingestion/AMQP_URL")
    with pytest.raises(ValueError, match="not in the catalog"):
        seed.rotation_target(folders, "postgres/NOPE")


def test_rotate_dry_run_writes_nothing(monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]) -> None:
    monkeypatch.setenv("INFISICAL_TOKEN", "x")
    assert seed.main(["--env", "dev", "--dry-run", "--rotate", "redis/REDIS_PASSWORD_FILES"]) == 0
    assert "would be rotated" in capsys.readouterr().out


def test_projects_are_per_environment(tmp_path: Path) -> None:
    catalog = tmp_path / "catalog.yaml"
    catalog.write_text("environments:\n  dev: {project: PENDING-MB-04B}\n  prod: {project: p-prod}\n")
    assert seed.project_for("prod", catalog) == "p-prod"
    with pytest.raises(ValueError, match="PENDING"):
        seed.project_for("dev", catalog)


def test_seeding_a_pending_project_stops_before_contacting_infisical(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("INFISICAL_TOKEN", "x")
    monkeypatch.setattr(seed, "project_for", lambda env: (_ for _ in ()).throw(ValueError(f"{env} PENDING")))
    assert seed.main(["--env", "dev", "--dry-run"]) == 2
