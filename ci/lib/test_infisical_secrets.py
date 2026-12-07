"""ADR-0024 addendum: CI reads only allowlisted Infisical secrets, never printing them (fake HTTP; no network)."""

import json
import sys
from collections.abc import Mapping
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).parent))
import infisical_secrets as inf

ENV = {
    "INFISICAL_UNIVERSAL_AUTH_CLIENT_ID": "cid",
    "INFISICAL_UNIVERSAL_AUTH_CLIENT_SECRET": "csecret-not-logged",
    "INFISICAL_PROJECT_ID": "proj-1",
}
ALLOW = {"SONARQUBE_TOKEN": ["/ci", "/sensitivity-scanner"], "ALLURE_SECURITY_USER": ["/testing"]}


class FakeInfisical:
    def __init__(self, store: dict[tuple[str, str], str], login_status: int = 200) -> None:
        self.store = store
        self.login_status = login_status
        self.calls: list[tuple[str, str, dict[str, str]]] = []

    def __call__(self, method: str, url: str, headers: Mapping[str, str], body: bytes | None) -> inf.Reply:
        self.calls.append((method, url, dict(headers)))
        if url.endswith("/v1/auth/universal-auth/login"):
            assert json.loads(body or b"{}") == {"clientId": "cid", "clientSecret": "csecret-not-logged"}
            return inf.Reply(self.login_status, json.dumps({"accessToken": "tok"}).encode())
        assert headers["Authorization"] == "Bearer tok"
        name = url.split("/v3/secrets/raw/")[1].split("?")[0]
        q = dict(p.split("=", 1) for p in url.split("?", 1)[1].split("&"))
        assert q["workspaceId"] == "proj-1"
        assert q["environment"] == "dev"
        value = self.store.get((name, q["secretPath"].replace("%2F", "/")))
        if value is None:
            return inf.Reply(404, b"{}")
        return inf.Reply(200, json.dumps({"secret": {"secretValue": value}}).encode())


def test_resolves_from_target_then_legacy_folder_and_logs_no_value() -> None:
    logs: list[str] = []
    fake = FakeInfisical({("SONARQUBE_TOKEN", "/sensitivity-scanner"): "sq-value"})
    got = inf.resolve(["SONARQUBE_TOKEN"], ENV, fake, logs.append, ALLOW)
    assert got == {"SONARQUBE_TOKEN": "sq-value"}
    assert logs == ["infisical: SONARQUBE_TOKEN from /sensitivity-scanner (legacy folder; move it to /ci)"]
    assert not any("sq-value" in m or "csecret" in m for m in logs)
    assert sum(1 for c in fake.calls if c[1].endswith("/login")) == 1  # one login for all reads


def test_job_environment_wins_over_infisical() -> None:
    fake = FakeInfisical({})
    assert inf.resolve(
        ["SONARQUBE_TOKEN"], {**ENV, "SONARQUBE_TOKEN": "from-gitlab"}, fake, lambda _m: None, ALLOW
    ) == {"SONARQUBE_TOKEN": "from-gitlab"}
    assert fake.calls == []


def test_only_allowlisted_names_can_be_read() -> None:
    with pytest.raises(inf.NotConfiguredError, match=r"not in ci/secrets\.tsv"):
        inf.resolve(["PG_SVC_PASSWORD_CASES"], ENV, FakeInfisical({}), lambda _m: None, ALLOW)


def test_missing_identity_or_secret_is_not_configured_and_login_failure_is_an_error() -> None:
    with pytest.raises(inf.NotConfiguredError, match="CLIENT_ID"):
        inf.resolve(["ALLURE_SECURITY_USER"], {"INFISICAL_PROJECT_ID": "p"}, FakeInfisical({}), lambda _m: None, ALLOW)
    with pytest.raises(inf.NotConfiguredError, match="not found in /testing"):
        inf.resolve(["ALLURE_SECURITY_USER"], ENV, FakeInfisical({}), lambda _m: None, ALLOW)
    with pytest.raises(inf.InfisicalError, match="login failed"):
        inf.resolve(["ALLURE_SECURITY_USER"], ENV, FakeInfisical({}, login_status=401), lambda _m: None, ALLOW)


def test_cli_exit_codes(capsys: pytest.CaptureFixture[str]) -> None:
    assert inf.main(["check", "NOT_ALLOWED"], ENV, FakeInfisical({})) == 2
    assert inf.main(["run", "SONARQUBE_TOKEN"], ENV, FakeInfisical({})) == 2  # no `-- command`
    assert inf.main(["check", "SONARQUBE_TOKEN"], ENV, FakeInfisical({}, login_status=500)) == 1
    assert "csecret-not-logged" not in capsys.readouterr().err


def test_shipped_allowlist_holds_only_ci_credentials() -> None:
    allowed = inf.load_allowlist()
    assert set(allowed) == {
        "SONARQUBE_TOKEN",
        "DEFECTDOJO_API_KEY",
        "ALLURE_SECURITY_USER",
        "ALLURE_SECURITY_PASS",
        "COSIGN_PRIVATE_KEY",
        "COSIGN_PASSWORD",
        "COSIGN_PUBLIC_KEY",
    }
    assert all(folders and all(f.startswith("/") for f in folders) for folders in allowed.values())


def test_run_passes_secrets_in_the_child_environment_and_returns_its_exit_code() -> None:
    fake = FakeInfisical({("ALLURE_SECURITY_USER", "/testing"): "ci-user"})
    probe = [
        sys.executable,
        "-c",
        "import os, sys; sys.exit(0 if os.environ.get('ALLURE_SECURITY_USER') == 'ci-user' else 7)",
    ]
    assert inf.main(["run", "ALLURE_SECURITY_USER", "--", *probe], ENV, fake) == 0
    assert inf.main(["run", "ALLURE_SECURITY_USER", "--", sys.executable, "-c", "raise SystemExit(3)"], ENV, fake) == 3
