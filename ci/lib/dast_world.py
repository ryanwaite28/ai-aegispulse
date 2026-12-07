"""DAST world for verify:dev:zap (PROJECT.md §9.2, slice 10f): a throwaway tenant + TENANT_ADMIN on dev, built through
the public API exactly like the E2E harness (tests/e2e/support/world.ts), so ZAP scans authenticated without any
standing scanner credential (owner decision 2026-12-06: no separate ZAP service account).

  python3 ci/lib/dast_world.py <token-file>

Logs in as the dev platform admin (E2E_PA_EMAIL / E2E_PA_PASSWORD, MB-21), creates tenant `dast-<run>` and its admin,
and writes that admin's access token (15 min TTL; the active scan is capped below that) to <token-file> (mode 0600).
Base URL: DAST_API_URL (default the dev gateway). Never prints a password or token.
Exit codes: 0 written · 1 an API call failed · 2 not configured (MB-21 variables missing).
"""

from __future__ import annotations

import json
import os
import secrets
import sys
import urllib.error
import urllib.parse
import urllib.request
from collections.abc import Callable, Mapping
from dataclasses import dataclass

UA = "aegispulse-ci/1.0"  # Cloudflare (error 1010) blocks the default Python-urllib agent
DEFAULT_API = "https://aegispulse-api.rmwhs-dev.space"


class ApiError(Exception):
    pass


@dataclass(frozen=True)
class Reply:
    status: int
    body: dict[str, object]


Http = Callable[[str, str, Mapping[str, str], dict[str, object] | None], Reply]


def urllib_http(base: str) -> Http:
    if urllib.parse.urlsplit(base).scheme not in ("http", "https"):
        raise ApiError("refusing a non-HTTP base URL")

    def call(method: str, path: str, headers: Mapping[str, str], body: dict[str, object] | None) -> Reply:
        data = None if body is None else json.dumps(body).encode()
        hdrs = {"User-Agent": UA, **({"Content-Type": "application/json"} if body is not None else {}), **headers}
        req = urllib.request.Request(base.rstrip("/") + path, data=data, method=method, headers=hdrs)  # noqa: S310
        try:
            with urllib.request.urlopen(req, timeout=30) as r:  # noqa: S310 (scheme checked above)
                raw = r.read()
                return Reply(r.status, json.loads(raw) if raw else {})
        except urllib.error.HTTPError as e:
            raw = e.read()
            try:
                return Reply(e.code, json.loads(raw) if raw else {})
            except ValueError:
                return Reply(e.code, {})

    return call


def _data(r: Reply, status: int, what: str) -> dict[str, object]:
    data = r.body.get("data")
    if r.status != status or not isinstance(data, dict):
        err = r.body.get("error")
        code = err.get("code") if isinstance(err, dict) else None
        raise ApiError(f"{what}: expected {status}, got {r.status} {code or ''}".rstrip())
    return data


def build(http: Http, pa_email: str, pa_password: str, run: str | None = None) -> str:
    """Returns the tenant admin's access token for a fresh tenant dast-<run>."""
    run = run or secrets.token_hex(3)
    pa = _data(
        http("POST", "/v1/auth/login", {}, {"tenantSlug": "platform", "email": pa_email, "password": pa_password}),
        200,
        "platform admin login",
    )["accessToken"]
    slug = f"dast-{run}"
    tenant = _data(
        http(
            "POST",
            "/v1/tenants",
            {"Authorization": f"Bearer {pa}", "Idempotency-Key": slug},
            {"slug": slug, "displayName": f"DAST {run}"},
        ),
        201,
        "create tenant",
    )
    email = f"tenant-admin@{slug}.example"
    password = f"Dast-{secrets.token_hex(12)}"
    _data(
        http(
            "POST",
            "/v1/users",
            {"Authorization": f"Bearer {pa}", "X-Aegis-Tenant": str(tenant["id"])},
            {"email": email, "displayName": "DAST admin", "roles": ["TENANT_ADMIN"], "initialPassword": password},
        ),
        201,
        "create tenant admin",
    )
    session = _data(
        http("POST", "/v1/auth/login", {}, {"tenantSlug": slug, "email": email, "password": password}),
        200,
        "tenant admin login",
    )
    return str(session["accessToken"])


def main(argv: list[str], env: Mapping[str, str] | None = None, http: Http | None = None) -> int:
    environ = os.environ if env is None else env
    if len(argv) != 1:
        print("usage: dast_world.py <token-file>", file=sys.stderr)
        return 2
    email, password = environ.get("E2E_PA_EMAIL"), environ.get("E2E_PA_PASSWORD")
    if not email or not password:
        print("dast: E2E_PA_EMAIL / E2E_PA_PASSWORD not set (MB-21); no authenticated scan", file=sys.stderr)
        return 2
    try:
        token = build(http or urllib_http(environ.get("DAST_API_URL", DEFAULT_API)), email, password)
    except (ApiError, urllib.error.URLError, TimeoutError, ValueError, KeyError) as e:
        print(f"dast: {e}", file=sys.stderr)
        return 1
    fd = os.open(argv[0], os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w") as f:
        f.write(token)
    print("dast: throwaway tenant and admin ready; token written (not shown)")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
