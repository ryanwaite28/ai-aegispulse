"""FR-MSG-04 / MB-10: alert loader logic against a fake OpenObserve (no network)."""

import importlib.util
import sys
from pathlib import Path
from typing import Any

import pytest

_spec = importlib.util.spec_from_file_location("load_alerts", Path(__file__).with_name("load_alerts.py"))
assert _spec is not None
assert _spec.loader is not None
la = importlib.util.module_from_spec(_spec)
sys.modules["load_alerts"] = la
_spec.loader.exec_module(la)


def test_fr_msg_04_scope_promql_adds_env_matcher_to_every_selector() -> None:
    assert (
        la.scope_promql("sum(increase(aegispulse_dead_letters_recorded_total[5m]))", "dev")
        == 'sum(increase(aegispulse_dead_letters_recorded_total{deployment_environment_name="dev"}[5m]))'
    )
    assert (
        la.scope_promql('max(rabbitmq_queue_messages_ready{queue=~".+\\\\.dlq"})', "prod")
        == 'max(rabbitmq_queue_messages_ready{vhost="aegispulse-prod",queue=~".+\\\\.dlq"})'
    )


def test_fr_msg_04_scope_promql_refuses_unscoped_queries() -> None:
    with pytest.raises(ValueError, match="no AegisPulse"):
        la.scope_promql("sum(up[5m])", "dev")


def test_fr_msg_04_every_shipped_alert_renders_per_environment() -> None:
    alerts = la.load_definitions()
    assert {a["name"] for a in alerts} >= {"aegispulse-dlq-spike", "aegispulse-dlq-depth"}
    for env, other in (("dev", "prod"), ("prod", "dev")):
        for alert in alerts:
            out = la.alert_for_env(alert, env)
            assert out["name"].endswith(f"-{env}")
            assert out["destinations"] == [f"aegispulse-ntfy-{env}"]
            assert f'"{other}"' not in out["query_condition"]["promql"]
            assert "-" + other not in out["query_condition"]["promql"]


def test_fr_msg_04_destination_targets_env_topic_and_hides_nothing_unasked() -> None:
    dev = la.destination_for_env("dev", "https://ntfy.example.com/", None)
    assert dev["url"] == "https://ntfy.example.com/aegispulse-alerts-dev"
    assert dev["headers"]["Priority"] == "2"
    assert "Authorization" not in dev["headers"]
    prod = la.destination_for_env("prod", "https://ntfy.example.com", "tok")
    assert prod["url"].endswith("/aegispulse-alerts")
    assert prod["headers"]["Authorization"] == "Bearer tok"
    with pytest.raises(ValueError, match="https"):
        la.destination_for_env("dev", "http://ntfy.local", None)


class FakeO2:
    def __init__(self, streams: set[str]) -> None:
        self.streams = streams
        self.named: dict[str, dict[str, Any]] = {}
        self.alerts: dict[str, dict[str, Any]] = {}

    def __call__(self, method: str, path: str, body: dict[str, Any] | None) -> Any:
        if path == f"/api/v2/{la.ORG}/alerts" and method == "GET":
            return {"list": [{"name": a["name"], "alert_id": i} for i, a in self.alerts.items()]}
        if path.startswith(f"/api/v2/{la.ORG}/alerts"):
            assert body is not None
            if body["stream_name"] not in self.streams:
                raise la.ApiError(404, method, path, f"Stream {body['stream_name']} not found")
            key = path.rsplit("/", 1)[1] if method == "PUT" else f"a{len(self.alerts)}"
            self.alerts[key] = body
            return {}
        if method == "GET":
            if path not in self.named:
                raise la.ApiError(404, method, path, "not found")
            return self.named[path]
        assert body is not None
        self.named[path if method == "PUT" else f"{path}/{body['name']}"] = body
        return {}


def test_fr_msg_04_loader_is_idempotent_and_skips_streams_without_data() -> None:
    api = FakeO2({"aegispulse_dead_letters_recorded_total"})
    loader = la.Loader(api, dry_run=False, log=lambda _m: None)
    loader.run("dev", "https://ntfy.example.com", None, la.load_definitions())
    assert loader.skipped == ["aegispulse-dlq-depth-dev"]
    again = la.Loader(api, dry_run=False, log=lambda _m: None)
    again.run("dev", "https://ntfy.example.com", None, la.load_definitions())
    assert len(api.alerts) == 1
    assert again.actions == [
        "update template aegispulse-ntfy",
        "update destination aegispulse-ntfy-dev",
        "update alert aegispulse-dlq-spike-dev",
    ]


def test_fr_msg_04_main_requires_credentials_from_environment() -> None:
    assert la.main(["--env", "dev", "--ntfy-url", "https://ntfy.example.com"], environ={}) == 2


def test_fr_msg_04_default_org_is_the_identifier_not_the_display_name() -> None:
    # OpenObserve routes on org identifiers; org "aegispulse" has a generated one (2026-12-02: /api/aegispulse was 401)
    assert la.ORG != "aegispulse"
    assert la.ORG.isalnum()
