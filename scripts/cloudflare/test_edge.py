"""MB-11 edge automation against a fake Cloudflare API (no network): scoped, idempotent, never clobbers others."""

import importlib.util
import sys
from pathlib import Path
from typing import Any

import pytest

_spec = importlib.util.spec_from_file_location("edge", Path(__file__).with_name("edge.py"))
assert _spec is not None
assert _spec.loader is not None
edge = importlib.util.module_from_spec(_spec)
sys.modules["edge"] = edge
_spec.loader.exec_module(edge)

ORIGIN = "http://external-nginx-ingress-nginx-controller.ingress-nginx.svc.cluster.local:80"


class FakeCloudflare:
    def __init__(self, remote: bool = True) -> None:
        self.remote = remote
        self.ingress: list[dict[str, Any]] = [
            {"hostname": "openobserve.rmwhs.com", "service": ORIGIN, "originRequest": {"noTLSVerify": False}},
            {"hostname": "gitlab.rmwhs.com", "service": "http://10.0.0.5:80"},
            {"service": "http_status:404"},
        ]
        self.dns: dict[str, dict[str, Any]] = {}
        self.rulesets: dict[str, list[dict[str, Any]]] = {
            "z-rmwhs.com/http_request_firewall_custom": [
                {"id": "x", "description": "owner rule", "expression": "true", "action": "log"}
            ]
        }
        self.writes: list[tuple[str, str]] = []

    def __call__(self, method: str, path: str, body: dict[str, Any] | None) -> dict[str, Any]:
        if method != "GET":
            self.writes.append((method, path))
        if path == "/accounts/acc/cfd_tunnel/tun":
            return {"result": {"name": "homelab", "remote_config": self.remote}}
        if path == "/accounts/acc/cfd_tunnel/tun/configurations":
            if method == "GET":
                return {"result": {"config": {"ingress": self.ingress, "warp-routing": {"enabled": False}}}}
            assert body is not None
            assert body["config"]["warp-routing"] == {"enabled": False}
            self.ingress = body["config"]["ingress"]
            return {}
        if path.startswith("/zones?name="):
            zone = path.split("=", 1)[1]
            return {"result": [{"id": f"z-{zone}"}]}
        if "/dns_records" in path:
            if method == "GET":
                name = path.split("name=", 1)[1]
                return {"result": [self.dns[name]] if name in self.dns else []}
            assert body is not None
            self.dns[body["name"]] = {"id": body["name"], **body}
            return {}
        if "/rulesets/phases/" in path:
            zid = path.split("/")[2]
            phase = path.split("/")[5]
            key = f"{zid}/{phase}"
            if method == "GET":
                if key not in self.rulesets:
                    raise edge.ApiError(404, method, path, "not found")
                rules = [
                    r | ({"ratelimit": r["ratelimit"] | {"requests_to_origin": False}} if "ratelimit" in r else {})
                    for r in self.rulesets[key]
                ]
                return {"result": {"rules": [{"id": "r", "version": "1", **r} for r in rules]}}
            assert body is not None
            self.rulesets[key] = body["rules"]
            return {}
        raise AssertionError(f"unexpected {method} {path}")


def run(api: FakeCloudflare, apply: bool) -> list[str]:
    e = edge.Edge(api, "acc", "tun", apply, log=lambda _m: None)
    e.run("openobserve.rmwhs.com")
    changes: list[str] = e.changes
    return changes


def test_mb11_plan_changes_nothing() -> None:
    api = FakeCloudflare()
    assert run(api, apply=False)
    assert api.writes == []


def test_mb11_apply_adds_six_hosts_before_catch_all_and_keeps_others() -> None:
    api = FakeCloudflare()
    run(api, apply=True)
    hosts = [r.get("hostname") for r in api.ingress]
    assert hosts[:2] == ["openobserve.rmwhs.com", "gitlab.rmwhs.com"]
    assert hosts[-1] is None
    assert set(hosts[2:-1]) == set(edge.hostnames())
    assert len(hosts) == 9
    assert all(r["service"] == ORIGIN for r in api.ingress if str(r.get("hostname", "")).startswith("aegispulse"))
    assert api.ingress[0]["originRequest"] == {"noTLSVerify": False}
    assert {r["content"] for r in api.dns.values()} == {"tun.cfargotunnel.com"}
    assert all(r["proxied"] for r in api.dns.values())
    custom = api.rulesets["z-rmwhs.com/http_request_firewall_custom"]
    assert custom[0]["description"] == "owner rule"
    assert "id" not in custom[0]
    assert custom[1]["description"].startswith("aegispulse:")


def test_mb11_second_apply_is_a_no_op() -> None:
    api = FakeCloudflare()
    run(api, apply=True)
    api.writes.clear()
    assert run(api, apply=True) == []
    assert api.writes == []


def test_mb11_waf_rules_scope_to_the_zone_api_host() -> None:
    ratelimit, custom = edge.waf_rules("rmwhs-dev.space")
    assert {r["ratelimit"]["requests_per_period"] for r in ratelimit} == {10, 120}
    assert all('"aegispulse-api.rmwhs-dev.space"' in r["expression"] for r in ratelimit + custom)
    assert 'ne "POST"' in custom[0]["expression"]


def test_mb11_refuses_locally_managed_tunnel_and_foreign_dns_records() -> None:
    with pytest.raises(ValueError, match="locally managed"):
        run(FakeCloudflare(remote=False), apply=False)
    api = FakeCloudflare()
    api.dns["aegispulse.rmwhs.com"] = {"id": "a", "type": "A", "name": "aegispulse.rmwhs.com", "content": "1.2.3.4"}
    with pytest.raises(ValueError, match="already has a A record"):
        run(api, apply=False)


def test_mb11_main_requires_token_from_environment() -> None:
    assert edge.main(["--account-id", "acc", "--tunnel-id", "tun"], environ={}) == 2
