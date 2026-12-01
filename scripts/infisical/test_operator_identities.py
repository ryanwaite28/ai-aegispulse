"""MB-08 automation: converge operator identities idempotently against a fake Infisical API and cluster (no network)."""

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
main = oi.main

PROJECT = "11111111-1111-1111-1111-111111111111"
OTHER = "22222222-2222-2222-2222-222222222222"
FAKE_SECRET = "fake-client-secret-value"


class FakeKube:
    def __init__(self) -> None:
        self.secrets: dict[tuple[str, str], dict[str, Any]] = {}

    def secret_exists(self, namespace: str, name: str) -> bool:
        return (namespace, name) in self.secrets

    def apply(self, manifest: dict[str, Any]) -> None:
        meta = manifest["metadata"]
        self.secrets[(meta["namespace"], meta["name"])] = manifest


class FakeInfisical:
    def __init__(self) -> None:
        self.other_members: dict[str, dict[str, Any]] = {}
        self.identities: list[dict[str, Any]] = []
        self.ua: dict[str, dict[str, Any]] = {}
        self.client_secrets: dict[str, list[dict[str, Any]]] = {}
        self.members: dict[str, dict[str, Any]] = {}
        self.calls: list[tuple[str, str]] = []

    def __call__(self, method: str, path: str, body: dict[str, Any] | None) -> dict[str, Any]:
        self.calls.append((method, path))
        if (method, path) == ("GET", f"/v1/projects/{PROJECT}"):
            return {"project": {"orgId": "org-1"}}
        if path.startswith(f"/v1/projects/{OTHER}/identity-memberships/"):
            ident = path.rsplit("/", 1)[1]
            if method == "GET":
                if ident not in self.other_members:
                    raise ApiError(404, method, path, "not found")
                return {"identityMembership": self.other_members[ident]}
            assert method == "DELETE"
            del self.other_members[ident]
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
        if path.startswith("/v1/auth/universal-auth/identities/"):
            parts = path.split("/")
            ident = parts[5]
            if len(parts) == 6:
                if method == "GET":
                    if ident not in self.ua:
                        raise ApiError(404, method, path, "not found")
                    return {"identityUniversalAuth": self.ua[ident]}
                assert body is not None
                self.ua[ident] = {"clientId": f"cid-{ident}", **body}
                return {"identityUniversalAuth": self.ua[ident]}
            secrets = self.client_secrets.setdefault(ident, [])
            if parts[-1] == "revoke":
                next(s for s in secrets if s["id"] == parts[-2])["isClientSecretRevoked"] = True
                return {}
            if method == "GET":
                return {"clientSecretData": secrets}
            data = {"id": f"cs-{len(secrets)}", "isClientSecretRevoked": False}
            secrets.append(data)
            return {"clientSecret": FAKE_SECRET, "clientSecretData": data}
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


def converge(
    api: FakeInfisical, kube: FakeKube, env: str, dry_run: bool = False, rotate: bool = False
) -> tuple[str | None, list[str], list[str]]:
    logs: list[str] = []
    conv = Converger(api, PROJECT, dry_run, other_project_id=OTHER, kube=kube, rotate=rotate, log=logs.append)
    return conv.run(env), conv.actions, logs


def test_mb08_first_run_sets_up_universal_auth_and_writes_credentials_into_the_namespace() -> None:
    api, kube = FakeInfisical(), FakeKube()
    ident, actions, logs = converge(api, kube, "dev")
    assert ident == "id-aegispulse-operator-dev"
    assert actions[0] == "create identity aegispulse-operator-dev (org role no-access)"
    assert api.identities[0]["role"] == "no-access"
    assert api.ua[ident]["accessTokenTTL"] == oi.TOKEN_TTL_SECONDS
    assert api.members[ident] == {"roles": [{"role": "viewer", "isTemporary": False}]}
    secret = kube.secrets[("aegispulse-dev", "aegispulse-infisical-universal-auth")]
    assert secret["stringData"] == {"clientId": f"cid-{ident}", "clientSecret": FAKE_SECRET}
    assert not any(FAKE_SECRET in line for line in logs)


def test_mb08_second_run_keeps_the_existing_client_secret() -> None:
    api, kube = FakeInfisical(), FakeKube()
    converge(api, kube, "dev")
    ident, _, _ = converge(api, kube, "dev")
    assert len(api.identities) == 1
    assert ident is not None
    assert len(api.client_secrets[ident]) == 1
    assert ("PATCH", f"/v1/auth/universal-auth/identities/{ident}") in api.calls


def test_mb08_rotate_writes_a_new_secret_then_revokes_the_old_one() -> None:
    api, kube = FakeInfisical(), FakeKube()
    ident, _, _ = converge(api, kube, "prod")
    assert ident is not None
    converge(api, kube, "prod", rotate=True)
    first, second = api.client_secrets[ident]
    assert first["isClientSecretRevoked"] is True
    assert second["isClientSecretRevoked"] is False
    assert ("aegispulse", "aegispulse-infisical-universal-auth") in kube.secrets


def test_mb08_dry_run_writes_nothing() -> None:
    api, kube = FakeInfisical(), FakeKube()
    ident, actions, _ = converge(api, kube, "prod", dry_run=True)
    assert ident is None
    assert len(actions) == 4
    assert all(method == "GET" or path.endswith("/search") for method, path in api.calls)
    assert kube.secrets == {}


def test_mb08_identity_is_removed_from_the_other_environments_project() -> None:
    api, kube = FakeInfisical(), FakeKube()
    ident, _, _ = converge(api, kube, "dev")
    assert ident is not None
    api.other_members[ident] = {"roles": [{"role": "no-access"}]}
    _, actions, _ = converge(api, kube, "dev", dry_run=True)
    assert "remove aegispulse-operator-dev from the other environment's project" in actions
    assert ident in api.other_members
    converge(api, kube, "dev")
    assert api.other_members == {}


def test_mb08_projects_are_per_environment_and_never_shared(tmp_path: Path) -> None:
    catalog = tmp_path / "catalog.yaml"
    catalog.write_text("environments:\n  dev: {project: PENDING-MB-04B}\n  prod: {project: p-prod}\n")
    assert oi.project_ids("prod", catalog) == ("p-prod", None)
    with pytest.raises(ValueError, match="PENDING"):
        oi.project_ids("dev", catalog)
    catalog.write_text("environments:\n  dev: {project: same}\n  prod: {project: same}\n")
    with pytest.raises(ValueError, match="different"):
        oi.project_ids("dev", catalog)
    catalog.write_text("environments:\n  dev: {project: p-dev}\n  prod: {project: p-prod}\n")
    assert oi.project_ids("dev", catalog) == ("p-dev", "p-prod")


def test_mb08_refuses_empty_credentials_and_missing_token() -> None:
    with pytest.raises(ValueError, match="empty"):
        oi.credentials_manifest("aegispulse-dev", "cid", "")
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
