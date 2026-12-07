"""CI access to Infisical secrets (ADR-0024 addendum, owner decision 2026-12-02).

  python3 ci/lib/infisical_secrets.py run NAME [NAME...] -- command [args...]   run command with the secrets in env
  python3 ci/lib/infisical_secrets.py check NAME [NAME...]                      where each resolves (never the value)
  (library) resolve(["NAME", ...]) -> {"NAME": value}

Only names listed in ci/secrets.tsv can be fetched (an allowlist: a CI job cannot ask for runtime secrets such as
database passwords). Each entry gives the folders to search in order; a name found in a legacy folder is reported so
it can be moved. A value already present in the environment (e.g. a GitLab variable) wins over Infisical.

Machine identity (GitLab CI/CD variables): INFISICAL_UNIVERSAL_AUTH_CLIENT_ID / _CLIENT_SECRET, Universal Auth.
Target: INFISICAL_PROJECT_ID, INFISICAL_ENV (default dev), INFISICAL_API_URL (default: the in-cluster service, so CI
never goes through Cloudflare). Values never reach argv, stdout or logs.
Exit codes (run/check): 2 = identity not configured or a secret not found (callers treat 2 as "not configured");
1 = Infisical call failed; otherwise the command's own exit code (run waits for it).
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
import urllib.error
import urllib.parse
import urllib.request
from collections.abc import Callable, Mapping
from dataclasses import dataclass
from pathlib import Path

UA = "aegispulse-ci/1.0"  # Cloudflare (error 1010) blocks the default Python-urllib agent on the public hostname
DEFAULT_API = "http://infisical-infisical-standalone-infisical.infisical.svc.cluster.local:8080/api"
ALLOWLIST = Path(__file__).resolve().parents[1] / "secrets.tsv"


class NotConfiguredError(Exception):
    """Exit 2: no identity, or the secret is in none of its folders."""


class InfisicalError(Exception):
    """Exit 1: an Infisical call failed."""


@dataclass(frozen=True)
class Reply:
    status: int
    body: bytes


Http = Callable[[str, str, Mapping[str, str], bytes | None], Reply]


def urllib_http(method: str, url: str, headers: Mapping[str, str], body: bytes | None) -> Reply:
    if urllib.parse.urlsplit(url).scheme not in ("http", "https"):
        raise InfisicalError("refusing a non-HTTP Infisical URL")
    req = urllib.request.Request(url, data=body, method=method, headers={"User-Agent": UA, **headers})  # noqa: S310
    try:
        with urllib.request.urlopen(req, timeout=30) as r:  # noqa: S310 (scheme checked above)
            return Reply(r.status, r.read())
    except urllib.error.HTTPError as e:
        return Reply(e.code, e.read())


def load_allowlist(path: Path = ALLOWLIST) -> dict[str, list[str]]:
    """NAME -> folders to search, from `NAME<TAB>/folder[,/legacy-folder]<TAB>purpose`."""
    out: dict[str, list[str]] = {}
    for line in path.read_text().splitlines():
        if not line.strip() or line.startswith("#"):
            continue
        name, folders, *_ = line.split("\t")
        out[name] = [f.strip() for f in folders.split(",") if f.strip()]
    return out


@dataclass
class Client:
    env: Mapping[str, str]
    http: Http = urllib_http
    _token: str | None = None

    @property
    def base(self) -> str:
        return self.env.get("INFISICAL_API_URL", DEFAULT_API).rstrip("/")

    def token(self) -> str:
        if self._token is None:
            cid = self.env.get("INFISICAL_UNIVERSAL_AUTH_CLIENT_ID")
            secret = self.env.get("INFISICAL_UNIVERSAL_AUTH_CLIENT_SECRET")
            if not cid or not secret:
                raise NotConfiguredError("INFISICAL_UNIVERSAL_AUTH_CLIENT_ID / _CLIENT_SECRET are not set")
            r = self.http(
                "POST",
                f"{self.base}/v1/auth/universal-auth/login",
                {"Content-Type": "application/json"},
                json.dumps({"clientId": cid, "clientSecret": secret}).encode(),
            )
            if r.status != 200:
                raise InfisicalError(f"Universal Auth login failed: HTTP {r.status}")
            self._token = str(json.loads(r.body)["accessToken"])
        return self._token

    def get(self, name: str, folder: str) -> str | None:
        project = self.env.get("INFISICAL_PROJECT_ID")
        if not project:
            raise NotConfiguredError("INFISICAL_PROJECT_ID is not set")
        q = urllib.parse.urlencode(
            {
                "workspaceId": project,
                "environment": self.env.get("INFISICAL_ENV", "dev"),
                "secretPath": folder,
                "expandSecretReferences": "true",
                "viewSecretValue": "true",
            }
        )
        r = self.http(
            "GET",
            f"{self.base}/v3/secrets/raw/{urllib.parse.quote(name)}?{q}",
            {"Authorization": f"Bearer {self.token()}"},
            None,
        )
        if r.status == 404:
            return None
        if r.status != 200:
            raise InfisicalError(f"reading {name} from {folder}: HTTP {r.status}")
        value = json.loads(r.body).get("secret", {}).get("secretValue")
        return value if isinstance(value, str) and value else None


def resolve(
    names: list[str],
    env: Mapping[str, str] | None = None,
    http: Http = urllib_http,
    log: Callable[[str], None] = lambda m: print(m, file=sys.stderr),
    allowlist: dict[str, list[str]] | None = None,
) -> dict[str, str]:
    environ = os.environ if env is None else env
    allowed = load_allowlist() if allowlist is None else allowlist
    client = Client(environ, http)
    out: dict[str, str] = {}
    for name in names:
        if name not in allowed:
            raise NotConfiguredError(f"{name} is not in ci/secrets.tsv (CI may only read allowlisted secrets)")
        if environ.get(name):
            out[name] = environ[name]
            log(f"infisical: {name} from the job environment")
            continue
        folders = allowed[name]
        for i, folder in enumerate(folders):
            value = client.get(name, folder)
            if value is not None:
                out[name] = value
                note = f" (legacy folder; move it to {folders[0]})" if i > 0 else ""
                log(f"infisical: {name} from {folder}{note}")
                break
        else:
            raise NotConfiguredError(f"{name} not found in {', '.join(folders)}")
    return out


def main(argv: list[str], env: Mapping[str, str] | None = None, http: Http = urllib_http) -> int:
    if len(argv) < 2 or argv[0] not in ("run", "check"):
        print(__doc__.strip().splitlines()[2], file=sys.stderr)
        return 2
    cmd, rest = argv[0], argv[1:]
    names, command = (rest[: rest.index("--")], rest[rest.index("--") + 1 :]) if "--" in rest else (rest, [])
    if cmd == "run" and not command:
        print("infisical: run needs `-- command`", file=sys.stderr)
        return 2
    try:
        values = resolve(names, env, http)
    except NotConfiguredError as e:
        print(f"infisical: not configured: {e}", file=sys.stderr)
        return 2
    except (InfisicalError, urllib.error.URLError, TimeoutError, ValueError, KeyError) as e:
        print(f"infisical: {e}", file=sys.stderr)
        return 1
    if cmd == "check":
        return 0
    child_env = {**(os.environ if env is None else env), **values}
    # Argument list, no shell: the command is the CI script's own; the secret values travel in env, never argv.
    return subprocess.run(command, env=child_env, check=False).returncode  # noqa: S603


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
