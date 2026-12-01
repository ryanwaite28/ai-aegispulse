"""MB-08 automation: converge operator identities idempotently against a fake Infisical API (no network)."""

import importlib.util
import sys
from pathlib import Path
from typing import Any

import pytest

_spec = importlib.util.spec_from_file_location(
    "operator_identities", Path(__file__).with_name("operator_identities.py")
)
assert _spec is not None
assert _spec.loader is not None
oi = importlib.util.module_from_spec(_spec)
sys.modules["operator_identities"] = oi
_spec.loader.exec_module(oi)
ApiError = oi.ApiError
Converger = oi.Converger
kubernetes_auth_body = oi.kubernetes_auth_body
main = oi.main
role_permissions = oi.role_permissions

CA = "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n"
PROJECT = "16d178ac-eebb-4295-9243-b52b04ff3286"


class FakeInfisical:
    def __init__(self) -> None:
        self.privileges: dict[str, dict[str, Any]] = {}
        self.identities: list[dict[str, Any]] = []
        self.k8s_auth: dict[str, dict[str, Any]] = {}
        self.members: dict[str, dict[str, Any]] = {}
        self.calls: list[tuple[str, str]] = []

    def __call__(self, method: str, path: str, body: dict[str, Any] | None) -> dict[str, Any]:
        self.calls.append((method, path))
        if (method, path) == ("GET", f"/v1/projects/{PROJECT}"):
            return {"project": {"orgId": "org-1"}}
        if path.startswith("/v2/identity-project-additional-privilege"):
            if method == "GET":
                ident = path.split("identityId=", 1)[1].split("&", 1)[0]
                return {"privileges": [p for p in self.privileges.values() if p["identityId"] == ident]}
            assert body is not None
            if method == "POST":
                assert body["identityId"] in self.members, "membership must exist before a privilege"
                self.privileges[f"pv-{len(self.privileges)}"] = {"id": f"pv-{len(self.privileges)}", **body}
            else:
                self.privileges[path.rsplit("/", 1)[1]].update(body)
            return {}
        if (method, path) == ("POST", "/v1/identities/search"):
            assert body is not None
            name = body["search"]["name"]["$eq"]
            return {"identities": [i for i in self.identities if i["identity"]["name"] == name]}
        if (method, path) == ("POST", "/v1/identities"):
            assert body is not None
            record = {"id": f"id-{body['name']}", "name": body["name"]}
            self.identities.append({"identity": record, "role": body["role"]})
            return {"identity": record}
        if path.startswith("/v1/auth/kubernetes-auth/identities/"):
            ident = path.rsplit("/", 1)[1]
            if method == "GET":
                if ident not in self.k8s_auth:
                    raise ApiError(404, method, path, "not found")
                return {"identityKubernetesAuth": self.k8s_auth[ident]}
            assert body is not None
            self.k8s_auth[ident] = body
            return {}
        if path.startswith(f"/v1/projects/{PROJECT}/identity-memberships/"):
            ident = path.rsplit("/", 1)[1]
            if method == "GET":
                if ident not in self.members:
                    raise ApiError(404, method, path, "not found")
                return {"identityMembership": self.members[ident]}
            assert body is not None
            self.members[ident] = body
            return {}
        raise AssertionError(f"unexpected call {method} {path}")


def converge(api: FakeInfisical, env: str, dry_run: bool = False) -> tuple[str | None, list[str]]:
    conv = Converger(api, PROJECT, dry_run, log=lambda _m: None)
    return conv.run(env, CA), conv.actions


def test_mb08_first_run_creates_role_identity_auth_and_membership() -> None:
    api = FakeInfisical()
    ident, actions = converge(api, "dev")
    assert ident == "id-aegispulse-operator-dev"
    assert actions[0] == "create identity aegispulse-operator-dev (org role no-access)"
    assert api.identities[0]["role"] == "no-access"
    auth = api.k8s_auth[ident]
    assert auth["allowedNamespaces"] == "aegispulse-dev"
    assert auth["allowedNames"] == "aegispulse-infisical-auth"
    assert auth["tokenReviewerJwt"] == ""
    assert api.members[ident] == {"roles": [{"role": "no-access", "isTemporary": False}]}
    (privilege,) = api.privileges.values()
    assert privilege["slug"] == "aegispulse-operator-read-dev"
    assert privilege["type"] == {"isTemporary": False}
    assert privilege["permissions"] == role_permissions("dev")


def test_mb08_second_run_updates_in_place_without_duplicates() -> None:
    api = FakeInfisical()
    converge(api, "dev")
    ident, actions = converge(api, "dev")
    assert len(api.identities) == 1
    assert len(api.privileges) == 1
    assert actions[-1].startswith("update privilege aegispulse-operator-read-dev")
    assert ("PATCH", f"/v1/auth/kubernetes-auth/identities/{ident}") in api.calls
    assert ("PATCH", f"/v1/projects/{PROJECT}/identity-memberships/{ident}") in api.calls


def test_mb08_dry_run_writes_nothing() -> None:
    api = FakeInfisical()
    ident, actions = converge(api, "prod", dry_run=True)
    assert ident is None
    assert len(actions) == 4
    assert all(method == "GET" or path.endswith("/search") for method, path in api.calls)


def test_mb08_refuses_identity_with_unexpected_extra_privileges() -> None:
    api = FakeInfisical()
    ident, _ = converge(api, "dev")
    assert ident is not None
    api.privileges["stray"] = {"id": "stray", "identityId": ident, "slug": "read-prod-too"}
    with pytest.raises(RuntimeError, match="other privileges"):
        converge(api, "dev")


def test_mb08_environments_never_share_scope() -> None:
    for env, other in (("dev", "prod"), ("prod", "dev")):
        perms = role_permissions(env)
        assert {p["subject"] for p in perms} == {"secrets", "secret-folders"}
        assert all(p["conditions"] == {"environment": {"$eq": env}} for p in perms)
        assert other not in str(perms)
        assert not {"create", "edit", "delete"} & {a for p in perms for a in p["action"]}
    assert kubernetes_auth_body("prod", CA)["allowedNamespaces"] == "aegispulse"


def test_mb08_rejects_missing_ca_and_missing_token() -> None:
    with pytest.raises(ValueError, match="CA"):
        kubernetes_auth_body("dev", "")
    assert main(["--env", "dev", "--dry-run"], environ={}) == 2


def test_mb08_transport_sends_explicit_user_agent_and_reports_non_api_errors(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import io
    import urllib.error
    import urllib.request

    seen: list[urllib.request.Request] = []

    def blocked(req: urllib.request.Request, timeout: float) -> None:
        seen.append(req)
        raise urllib.error.HTTPError(req.full_url, 403, "Forbidden", {}, io.BytesIO(b"error code: 1010\n"))  # type: ignore[arg-type]

    monkeypatch.setattr(urllib.request, "urlopen", blocked)
    with pytest.raises(ApiError, match="Forbidden: error code: 1010"):
        oi.http_transport("https://infisical.example/api", "tok")("GET", "/v1/x", None)
    assert seen[0].get_header("User-agent") == oi.USER_AGENT
