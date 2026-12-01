"""MB-10 / FR-MSG-04 (PROJECT.md §9.3 step 7, §9.7): load deploy/observability/alerts/*.json into OpenObserve.

Operator-run (never the AI agent or CI). One OpenObserve org (`aegispulse`) serves both environments, so every alert is
loaded once per environment, scoped to it, and sent to that environment's ntfy topic:

    O2_USER=<admin email> O2_PASSWORD=... [NTFY_TOKEN=...] \
      uv run python -I scripts/observability/load_alerts.py --env dev --ntfy-url https://<ntfy host> [--dry-run]

Converges, idempotently (create or update by name):
- template `aegispulse-ntfy` (shared, plain-text N-04 body);
- destination `aegispulse-ntfy-<env>`: POST <ntfy-url>/aegispulse-alerts[-dev], priority 4 (prod) / 2 (dev), and
  `Authorization: Bearer $NTFY_TOKEN` when set;
- each alert as `<name>-<env>` with its PromQL scoped to the environment: the services' metrics by the OTel resource
  label `deployment_environment_name` (verified against OpenObserve v1.1.2), broker metrics by `vhost`.
OpenObserve refuses an alert whose metric stream has no data yet: such alerts are skipped and the script exits 3, so
rerun it after the first deploy has produced the metric. Destination hosts must resolve publicly (OpenObserve SSRF
guard). Credentials come only from the environment and are never printed. Matches the OpenObserve v1.1.2 API.
"""

import argparse
import base64
import glob
import json
import os
import re
import sys
import urllib.error
import urllib.request
from collections.abc import Callable, Mapping
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

REPO = Path(__file__).resolve().parents[2]
ALERTS_DIR = REPO / "deploy" / "observability" / "alerts"
DEFAULT_URL = "https://openobserve.rmwhs.com"
ORG = "aegispulse"
TEMPLATE = "aegispulse-ntfy"
TOPICS = {"dev": "aegispulse-alerts-dev", "prod": "aegispulse-alerts"}
PRIORITY = {"dev": "2", "prod": "4"}  # §9.7: dev alerts are low priority
VHOSTS = {"dev": "aegispulse-dev", "prod": "aegispulse-prod"}
# How each metric family is tied to one environment. A metric not listed here is refused rather than loaded unscoped.
ENV_LABELS: dict[str, Callable[[str], str]] = {
    "aegispulse_": lambda env: f'deployment_environment_name="{env}"',
    "rabbitmq_": lambda env: f'vhost="{VHOSTS[env]}"',
}
TEMPLATE_BODY = (
    "{alert_name}: condition met {alert_count} time(s) in the last {alert_period} min "
    "(org {org_name}, stream {stream_name}). Runbook: docs/runbooks/dlq.md"
)

Json = dict[str, Any]
USER_AGENT = "aegispulse-ops/1.0"
Transport = Callable[[str, str, Json | None], Any]


class ApiError(Exception):
    def __init__(self, status: int, method: str, path: str, message: str) -> None:
        super().__init__(f"{method} {path} -> HTTP {status}: {message}")
        self.status = status


def http_transport(base: str, user: str, password: str) -> Transport:
    auth = base64.b64encode(f"{user}:{password}".encode()).decode()

    def call(method: str, path: str, body: Json | None) -> Any:
        data = json.dumps(body).encode() if body is not None else None
        req = urllib.request.Request(f"{base.rstrip('/')}{path}", data=data, method=method)  # noqa: S310 (operator URL)
        req.add_header("Authorization", f"Basic {auth}")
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


_SELECTOR = re.compile(r"\b((?:aegispulse|rabbitmq)_[a-z0-9_]+)(\{([^}]*)\})?")


def scope_promql(promql: str, env: str) -> str:
    """Add the environment matcher to every metric selector.

    `m[5m]` becomes `m{l="v"}[5m]`; `m{a="b"}` becomes `m{l="v",a="b"}`.
    """

    def add(match: re.Match[str]) -> str:
        metric, inner = match.group(1), match.group(3)
        label = next((fn(env) for prefix, fn in ENV_LABELS.items() if metric.startswith(prefix)), None)
        if label is None:
            raise ValueError(f"no environment label rule for metric {metric}")
        return f"{metric}{{{label}{',' + inner if inner else ''}}}"

    scoped = _SELECTOR.sub(add, promql)
    if scoped == promql:
        raise ValueError(f"PromQL has no AegisPulse or RabbitMQ metric to scope: {promql}")
    return scoped


def load_definitions(directory: Path = ALERTS_DIR) -> list[Json]:
    alerts: list[Json] = []
    for path in sorted(glob.glob(str(directory / "*.json"))):
        alerts.extend(json.loads(Path(path).read_text())["alerts"])
    return alerts


def alert_for_env(alert: Json, env: str) -> Json:
    out: Json = json.loads(json.dumps(alert))
    out["name"] = f"{alert['name']}-{env}"
    out["description"] = f"[{env}] {alert['description']}"
    out["destinations"] = [f"{TEMPLATE}-{env}"]
    query = out["query_condition"]
    if query.get("type") != "promql":
        raise ValueError(f"{alert['name']}: only promql alerts can be scoped per environment")
    query["promql"] = scope_promql(query["promql"], env)
    return out


def destination_for_env(env: str, ntfy_url: str, ntfy_token: str | None) -> Json:
    if not ntfy_url.startswith("https://"):
        raise ValueError("--ntfy-url must be https://")
    headers = {"Title": f"AegisPulse {env} alert", "Priority": PRIORITY[env], "Tags": "rotating_light"}
    if ntfy_token:
        headers["Authorization"] = f"Bearer {ntfy_token}"
    return {
        "name": f"{TEMPLATE}-{env}",
        "type": "http",
        "url": f"{ntfy_url.rstrip('/')}/{TOPICS[env]}",
        "method": "post",
        "template": TEMPLATE,
        "skip_tls_verify": False,
        "headers": headers,
    }


@dataclass
class Loader:
    api: Transport
    dry_run: bool
    org: str = ORG
    log: Callable[[str], None] = print
    actions: list[str] = field(default_factory=list)

    skipped: list[str] = field(default_factory=list)

    def _write(self, method: str, path: str, body: Json, what: str) -> None:
        if self.dry_run:
            self.actions.append(what)
            self.log(f"[dry-run] would {what}")
            return
        self.api(method, path, body)
        self.actions.append(what)
        self.log(what)

    def _exists(self, path: str) -> bool:
        try:
            self.api("GET", path, None)
        except ApiError as err:
            if err.status == 404:
                return False
            raise
        return True

    def upsert_named(self, kind: str, collection: str, body: Json) -> None:
        name = body["name"]
        item = f"{collection}/{name}"
        if self._exists(item):
            self._write("PUT", item, body, f"update {kind} {name}")
        else:
            self._write("POST", collection, body, f"create {kind} {name}")

    def alert_ids(self) -> dict[str, str]:
        listed = self.api("GET", f"/api/v2/{self.org}/alerts", None)
        rows = listed.get("list", []) if isinstance(listed, dict) else listed
        return {str(r["name"]): str(r.get("alert_id") or r.get("id")) for r in rows}

    def run(self, env: str, ntfy_url: str, ntfy_token: str | None, alerts: list[Json]) -> None:
        rendered = [alert_for_env(a, env) for a in alerts]  # validate everything before the first write
        template = {"name": TEMPLATE, "type": "http", "title": "AegisPulse alert", "body": TEMPLATE_BODY}
        self.upsert_named("template", f"/api/{self.org}/alerts/templates", template)
        destination = destination_for_env(env, ntfy_url, ntfy_token)
        self.upsert_named("destination", f"/api/{self.org}/alerts/destinations", destination)
        existing = self.alert_ids()
        for alert in rendered:
            try:
                if alert["name"] in existing:
                    path = f"/api/v2/{self.org}/alerts/{existing[alert['name']]}"
                    self._write("PUT", path, alert, f"update alert {alert['name']}")
                else:
                    self._write("POST", f"/api/v2/{self.org}/alerts", alert, f"create alert {alert['name']}")
            except ApiError as err:
                # OpenObserve refuses an alert on a stream that has no data yet; load it once the metric exists.
                if err.status != 404 or "stream" not in str(err).lower():
                    raise
                self.skipped.append(alert["name"])
                self.log(f"skipped alert {alert['name']}: stream {alert['stream_name']} has no data yet (rerun later)")


def main(argv: list[str] | None = None, environ: Mapping[str, str] = os.environ) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--env", choices=sorted(TOPICS), required=True)
    parser.add_argument("--ntfy-url", required=True, help="ntfy base URL, e.g. https://ntfy.example (no topic)")
    parser.add_argument("--openobserve-url", default=environ.get("O2_URL", DEFAULT_URL))
    parser.add_argument("--org", default=ORG)
    parser.add_argument("--dry-run", action="store_true")
    args = parser.parse_args(argv)
    user, password = environ.get("O2_USER"), environ.get("O2_PASSWORD")
    if not user or not password:
        print(
            "load_alerts: set O2_USER and O2_PASSWORD (an OpenObserve admin of the org) in the environment",
            file=sys.stderr,
        )
        return 2
    try:
        loader = Loader(http_transport(args.openobserve_url, user, password), args.dry_run, args.org)
        loader.run(args.env, args.ntfy_url, environ.get("NTFY_TOKEN") or None, load_definitions())
    except (ApiError, ValueError, KeyError) as err:
        print(f"load_alerts: {err}", file=sys.stderr)
        return 1
    planned = " planned" if args.dry_run else ""
    print(f"load_alerts [{args.env}]: {len(loader.actions)} change(s){planned}, {len(loader.skipped)} alert(s) skipped")
    return 3 if loader.skipped else 0


if __name__ == "__main__":
    sys.exit(main())
