"""Slice 10f: DAST world builder (fake API; no network)."""

import os
import stat
import sys
from collections.abc import Mapping
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).parent))
import dast_world as dw

ENV = {"E2E_PA_EMAIL": "pa@platform.example", "E2E_PA_PASSWORD": "pa-password-not-logged"}


class FakeApi:
    def __init__(self, fail_on: str | None = None) -> None:
        self.calls: list[tuple[str, str, dict[str, str], dict[str, object] | None]] = []
        self.fail_on = fail_on

    def __call__(self, method: str, path: str, headers: Mapping[str, str], body: dict[str, object] | None) -> dw.Reply:
        self.calls.append((method, path, dict(headers), body))
        if self.fail_on and path == self.fail_on:
            return dw.Reply(403, {"error": {"code": "FORBIDDEN", "message": "x"}})
        if path == "/v1/auth/login":
            token = "pa-token" if body and body.get("tenantSlug") == "platform" else "ta-token"
            return dw.Reply(200, {"data": {"accessToken": token}})
        if path == "/v1/tenants":
            return dw.Reply(201, {"data": {"id": "t-1"}})
        if path == "/v1/users":
            return dw.Reply(201, {"data": {"id": "u-1"}})
        return dw.Reply(404, {})


def test_builds_a_throwaway_tenant_admin_and_returns_its_token() -> None:
    api = FakeApi()
    assert dw.build(api, "pa@platform.example", "pw", run="abc123") == "ta-token"
    paths = [c[1] for c in api.calls]
    assert paths == ["/v1/auth/login", "/v1/tenants", "/v1/users", "/v1/auth/login"]
    tenant_call = api.calls[1]
    assert tenant_call[3] == {"slug": "dast-abc123", "displayName": "DAST abc123"}
    assert tenant_call[2]["Authorization"] == "Bearer pa-token"
    user_call = api.calls[2]
    assert user_call[2]["X-Aegis-Tenant"] == "t-1"
    assert user_call[3] is not None
    assert user_call[3]["roles"] == ["TENANT_ADMIN"]


def test_main_writes_the_token_0600_and_never_prints_secrets(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    out = tmp_path / "token"
    assert dw.main([str(out)], ENV, FakeApi()) == 0
    assert out.read_text() == "ta-token"
    assert stat.S_IMODE(os.stat(out).st_mode) == 0o600
    printed = capsys.readouterr()
    assert "ta-token" not in printed.out + printed.err
    assert "pa-password-not-logged" not in printed.out + printed.err


def test_exit_codes(tmp_path: Path) -> None:
    assert dw.main([str(tmp_path / "t")], {}, FakeApi()) == 2  # MB-21 missing
    assert dw.main([str(tmp_path / "t")], ENV, FakeApi(fail_on="/v1/tenants")) == 1
    assert dw.main([], ENV, FakeApi()) == 2
