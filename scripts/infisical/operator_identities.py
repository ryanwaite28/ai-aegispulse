"""MB-08 (PROJECT.md §9.3 step 4, ADR-0012): Infisical operator identities, one per environment, read-only there.

Operator-run from the MB-03 shell (INFISICAL_TOKEN from the svc_admin login). Never run by the AI agent or CI.

    uv run python -I scripts/infisical/operator_identities.py --env dev --dry-run   # what would change; writes nothing
    uv run python -I scripts/infisical/operator_identities.py --env dev
    uv run python -I scripts/infisical/operator_identities.py --env prod             # asks to type "prod"
    uv run python -I scripts/infisical/operator_identities.py --env dev --rotate     # new client secret, old revoked

For environment E (namespace N = aegispulse-dev | aegispulse) it converges, idempotently:
1. identity `aegispulse-operator-E`: org role no-access, delete protection on;
2. Universal Auth on it (ADR-0012 addendum 2026-12-01: v0.167.0 refuses Kubernetes Auth against the private
   in-cluster API address unless the whole server allows internal IPs, which stays off). When Secret
   aegispulse-infisical-universal-auth is missing in N (or with --rotate), one client secret is minted and written
   straight into that Secret through kubectl on stdin, never printed or stored elsewhere; --rotate then revokes the
   identity's other client secrets. The InfisicalSecrets read it through credentialsRef;
3. project membership with the built-in role `no-access`;
4. a permanent identity privilege `aegispulse-operator-read-E`: describeSecret + readValue on secrets and read on
   folders, environment E only.
Custom project roles need the Enterprise plan (v0.167.0 role-service: "plan RBAC restriction"); identity privileges
are not plan-gated, so no-access + one privilege gives the same least privilege on the free self-hosted edition.
It prints the identity ids (not secrets) for the overlays. API paths and bodies match Infisical v0.167.0 (its OpenAPI).
INFISICAL_TOKEN is only sent as the bearer header; the minted client secret goes only into the cluster Secret.
"""

import argparse
import json
import os
import subprocess
import sys
import urllib.error
import urllib.request
from collections.abc import Callable, Mapping
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

import yaml

REPO = Path(__file__).resolve().parents[2]
CATALOG = REPO / "deploy" / "infisical" / "secrets-catalog.yaml"
DEFAULT_DOMAIN = "https://infisical.rmwhs.com/api"
NAMESPACES = {"dev": "aegispulse-dev", "prod": "aegispulse"}
CREDENTIALS_SECRET = "aegispulse-infisical-universal-auth"  # noqa: S105 (a Secret name, not a value)
TOKEN_TTL_SECONDS = 86400  # the operator logs in again when its access token expires

Json = dict[str, Any]
USER_AGENT = "aegispulse-ops/1.0"


class ApiError(Exception):
    def __init__(self, status: int, method: str, path: str, message: str) -> None:
        super().__init__(f"{method} {path} -> HTTP {status}: {message}")
        self.status = status


Transport = Callable[[str, str, Json | None], Json]


def http_transport(domain: str, token: str) -> Transport:
    def call(method: str, path: str, body: Json | None) -> Json:
        data = json.dumps(body).encode() if body is not None else None
        req = urllib.request.Request(f"{domain.rstrip('/')}{path}", data=data, method=method)  # noqa: S310 (https domain)
        req.add_header("Authorization", f"Bearer {token}")
        req.add_header("Content-Type", "application/json")
        req.add_header("User-Agent", USER_AGENT)  # Cloudflare (error 1010) blocks the default Python-urllib agent
        try:
            with urllib.request.urlopen(req, timeout=30) as resp:  # noqa: S310
                raw = resp.read()
        except urllib.error.HTTPError as err:
            raw_err = err.read() or b"{}"
            try:
                message = str(json.loads(raw_err).get("message", err.reason))
            except ValueError:  # not the API answering, e.g. a Cloudflare block page ("error code: 1010")
                message = f"{err.reason}: {raw_err[:80].decode(errors='replace').strip()}"
            raise ApiError(err.code, method, path, message) from None
        return json.loads(raw) if raw else {}

    return call


def privilege_slug(env: str) -> str:
    return f"aegispulse-operator-read-{env}"


def identity_name(env: str) -> str:
    return f"aegispulse-operator-{env}"


def role_permissions(env: str) -> list[Json]:
    """Read-only on one environment: secret values and folders, nothing else (no imports, no write, no settings)."""
    return [
        {"subject": "secrets", "action": ["describeSecret", "readValue"], "conditions": {"environment": {"$eq": env}}},
        {"subject": "secret-folders", "action": ["read"], "conditions": {"environment": {"$eq": env}}},
    ]


def universal_auth_body() -> Json:
    return {"accessTokenTTL": TOKEN_TTL_SECONDS, "accessTokenMaxTTL": TOKEN_TTL_SECONDS, "accessTokenNumUsesLimit": 0}


def credentials_manifest(namespace: str, client_id: str, client_secret: str) -> Json:
    """The Secret the operator reads through credentialsRef (keys clientId / clientSecret)."""
    if not client_id or not client_secret:
        raise ValueError("refusing to write empty Universal Auth credentials")
    return {
        "apiVersion": "v1",
        "kind": "Secret",
        "type": "Opaque",
        "metadata": {
            "name": CREDENTIALS_SECRET,
            "namespace": namespace,
            "labels": {"app.kubernetes.io/part-of": "aegispulse", "app.kubernetes.io/component": "secrets"},
        },
        "stringData": {"clientId": client_id, "clientSecret": client_secret},
    }


class Kube:
    """kubectl through the operator's kubeconfig; manifests go on stdin, never argv, and output is discarded."""

    def secret_exists(self, namespace: str, name: str) -> bool:
        out = subprocess.run(
            ["kubectl", "-n", namespace, "get", "secret", name, "--ignore-not-found", "-o", "name"],
            check=True,
            capture_output=True,
            text=True,
        )
        return bool(out.stdout.strip())

    def apply(self, manifest: Json) -> None:
        subprocess.run(
            ["kubectl", "apply", "-f", "-"], input=json.dumps(manifest), check=True, capture_output=True, text=True
        )


@dataclass
class Converger:
    api: Transport
    project_id: str
    dry_run: bool
    kube: Kube = field(default_factory=Kube)
    rotate: bool = False
    log: Callable[[str], None] = print
    actions: list[str] = field(default_factory=list)

    def _write(self, method: str, path: str, body: Json, what: str) -> Json:
        self.actions.append(what)
        if self.dry_run:
            self.log(f"[dry-run] would {what}")
            return {}
        out = self.api(method, path, body)
        self.log(what)
        return out

    def _get_or_none(self, path: str) -> Json | None:
        try:
            return self.api("GET", path, None)
        except ApiError as err:
            if err.status in (400, 404):
                return None
            raise

    def org_id(self) -> str:
        return str(self.api("GET", f"/v1/projects/{self.project_id}", None)["project"]["orgId"])

    def ensure_privilege(self, env: str, identity_id: str | None) -> None:
        slug = privilege_slug(env)
        body: Json = {"slug": slug, "permissions": role_permissions(env), "type": {"isTemporary": False}}
        what = f"privilege {slug} (read secrets in environment {env} only) on {identity_name(env)}"
        collection = "/v2/identity-project-additional-privilege"
        if identity_id is None:
            self._write("POST", collection, body | {"projectId": self.project_id}, f"grant {what}")
            return
        listed = self.api("GET", f"{collection}?identityId={identity_id}&projectId={self.project_id}", None)
        privileges = listed.get("privileges", [])
        others = [str(p.get("slug")) for p in privileges if p.get("slug") != slug]
        if others:
            raise RuntimeError(f"{identity_name(env)} has other privileges {others}: remove them in the UI first")
        existing = next((p for p in privileges if p.get("slug") == slug), None)
        if existing is None:
            payload = body | {"identityId": identity_id, "projectId": self.project_id}
            self._write("POST", collection, payload, f"grant {what}")
        else:
            self._write("PATCH", f"{collection}/{existing['id']}", body, f"update {what}")

    def ensure_identity(self, env: str, org_id: str) -> str | None:
        name = identity_name(env)
        found = self.api("POST", "/v1/identities/search", {"search": {"name": {"$eq": name}}, "limit": 10}).get(
            "identities", []
        )
        match = [i for i in found if i.get("identity", {}).get("name") == name]
        if len(match) > 1:
            raise RuntimeError(f"{len(match)} identities named {name}: resolve in the UI first")
        if match:
            ident = str(match[0]["identity"]["id"])
            self.log(f"identity {name} exists ({ident}); org role {match[0].get('role')}")
            if match[0].get("role") != "no-access":
                role = match[0].get("role")
                self.log(f"WARNING: {name} org role is {role!r}, expected 'no-access': fix it in the UI")
            return ident
        body = {"name": name, "organizationId": org_id, "role": "no-access", "hasDeleteProtection": True}
        out = self._write("POST", "/v1/identities", body, f"create identity {name} (org role no-access)")
        return str(out["identity"]["id"]) if out else None

    def ensure_universal_auth(self, env: str, identity_id: str | None) -> str | None:
        """Configure Universal Auth; return its clientId (an identifier, not a secret)."""
        what = f"Universal Auth on {identity_name(env)} (access token TTL {TOKEN_TTL_SECONDS}s)"
        if identity_id is None:
            self._write("POST", "/v1/auth/universal-auth/identities/<new>", universal_auth_body(), f"configure {what}")
            return None
        path = f"/v1/auth/universal-auth/identities/{identity_id}"
        current = self._get_or_none(path)
        method = "PATCH" if current is not None else "POST"
        out = self._write(
            method, path, universal_auth_body(), f"{'update' if method == 'PATCH' else 'configure'} {what}"
        )
        ua = (out or current or {}).get("identityUniversalAuth") or {}
        return str(ua["clientId"]) if ua.get("clientId") else None

    def ensure_credentials(self, env: str, identity_id: str | None, client_id: str | None) -> None:
        namespace = NAMESPACES[env]
        exists = self.kube.secret_exists(namespace, CREDENTIALS_SECRET)
        if exists and not self.rotate:
            self.log(f"credentials Secret {namespace}/{CREDENTIALS_SECRET} present (use --rotate to replace it)")
            return
        what = f"mint a client secret and write it into {namespace}/{CREDENTIALS_SECRET}"
        self.actions.append(what)
        if self.dry_run or identity_id is None or client_id is None:
            self.log(f"[dry-run] would {what}" + ("; then revoke the other client secrets" if self.rotate else ""))
            return
        base = f"/v1/auth/universal-auth/identities/{identity_id}/client-secrets"
        minted = self.api("POST", base, {"description": f"{identity_name(env)} operator", "ttl": 0, "numUsesLimit": 0})
        new_id = str(minted["clientSecretData"]["id"])
        self.kube.apply(credentials_manifest(namespace, client_id, str(minted["clientSecret"])))
        self.log(f"wrote {namespace}/{CREDENTIALS_SECRET} (client secret id {new_id})")
        if not self.rotate:
            return
        for old in self.api("GET", base, None).get("clientSecretData", []):
            if str(old["id"]) != new_id and not old.get("isClientSecretRevoked"):
                self.api("POST", f"{base}/{old['id']}/revoke", {})
                self.log(f"revoked older client secret id {old['id']}")

    def ensure_membership(self, env: str, identity_id: str | None) -> None:
        body = {"roles": [{"role": "no-access", "isTemporary": False}]}
        what = f"project membership for {identity_name(env)} with built-in role no-access"
        if identity_id is None:
            self._write("POST", f"/v1/projects/{self.project_id}/identity-memberships/<new>", body, f"add {what}")
            return
        path = f"/v1/projects/{self.project_id}/identity-memberships/{identity_id}"
        method = "PATCH" if self._get_or_none(path) is not None else "POST"
        self._write(method, path, body, f"{'set' if method == 'PATCH' else 'add'} {what}")

    def run(self, env: str) -> str | None:
        org = self.org_id()
        ident = self.ensure_identity(env, org)
        client_id = self.ensure_universal_auth(env, ident)
        self.ensure_membership(env, ident)
        self.ensure_privilege(env, ident)
        self.ensure_credentials(env, ident, client_id)
        return ident


def project_id(path: Path = CATALOG) -> str:
    return str(yaml.safe_load(path.read_text())["project"])


def main(argv: list[str] | None = None, environ: Mapping[str, str] = os.environ) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--env", choices=sorted(NAMESPACES), required=True)
    parser.add_argument("--dry-run", action="store_true")
    parser.add_argument("--rotate", action="store_true", help="mint a new client secret and revoke the others")
    args = parser.parse_args(argv)
    token = environ.get("INFISICAL_TOKEN")
    if not token:
        print("operator_identities: INFISICAL_TOKEN is not set; log in as svc_admin first (MB-03)", file=sys.stderr)
        return 2
    if args.env == "prod" and not args.dry_run and input("type 'prod' to change the production identity: ") != "prod":
        print("aborted", file=sys.stderr)
        return 1
    domain = environ.get("INFISICAL_DOMAIN", DEFAULT_DOMAIN)
    try:
        conv = Converger(http_transport(domain, token), project_id(), args.dry_run, rotate=args.rotate)
        ident = conv.run(args.env)
    except (ApiError, RuntimeError, ValueError, subprocess.CalledProcessError) as err:
        print(f"operator_identities: {err}", file=sys.stderr)
        return 1
    print(f"{identity_name(args.env)} identity id: {ident or '(created on a real run)'}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
