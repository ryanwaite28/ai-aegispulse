"""MB-11 (PROJECT.md §5.9, §9.3 step 6): AegisPulse hostnames on the shared Cloudflare Tunnel, plus the WAF rules.

Operator-run with a scoped API token (never the AI agent or CI). Plan first, then apply:

    export CLOUDFLARE_API_TOKEN=...   # in your own shell
    uv run python -I scripts/cloudflare/edge.py --account-id <id> --tunnel-id <id>            # plan only
    uv run python -I scripts/cloudflare/edge.py --account-id <id> --tunnel-id <id> --apply

Token permissions: Account > Cloudflare Tunnel > Edit; Zone > DNS > Edit and Zone > WAF > Edit, on rmwhs.com and
rmwhs-dev.space only. Account and tunnel ids are not secrets.

For both zones it converges, idempotently and without touching anything that is not AegisPulse's:
- tunnel ingress (remotely managed tunnels only): `aegispulse`, `aegispulse-api`, `aegispulse-objects` → the same
  origin service the reference hostname already uses (default openobserve.rmwhs.com, also behind nginx-external),
  inserted before the catch-all; other hostnames keep their order and settings;
- proxied CNAMEs `<host>` → `<tunnel-id>.cfargotunnel.com` (an existing record of another type is reported, never
  replaced);
- WAF (§5.9), rules identified by an `aegispulse:` description prefix, all other rules kept:
  rate limit `/v1/auth/login` 10/min/IP and `/webhooks/*` 120/min/IP on the API host; block non-POST on `/webhooks/*`.
"""

import argparse
import json
import os
import sys
import urllib.error
import urllib.request
from collections.abc import Callable, Mapping
from dataclasses import dataclass, field
from typing import Any

API = "https://api.cloudflare.com/client/v4"
ZONES = {"rmwhs.com": "prod", "rmwhs-dev.space": "dev"}
LABELS = ("aegispulse", "aegispulse-api", "aegispulse-objects")
PREFIX = "aegispulse:"
DEFAULT_REFERENCE = "openobserve.rmwhs.com"
RATELIMIT_KEYS = ("characteristics", "period", "requests_per_period", "mitigation_timeout")

Json = dict[str, Any]
USER_AGENT = "aegispulse-ops/1.0"
Transport = Callable[[str, str, Json | None], Json]


class ApiError(Exception):
    def __init__(self, status: int, method: str, path: str, message: str) -> None:
        super().__init__(f"{method} {path} -> HTTP {status}: {message}")
        self.status = status


def http_transport(token: str) -> Transport:
    def call(method: str, path: str, body: Json | None) -> Json:
        data = json.dumps(body).encode() if body is not None else None
        req = urllib.request.Request(f"{API}{path}", data=data, method=method)  # noqa: S310 (fixed https API)
        req.add_header("Authorization", f"Bearer {token}")
        req.add_header("Content-Type", "application/json")
        req.add_header("User-Agent", USER_AGENT)  # Cloudflare (error 1010) blocks the default Python-urllib agent
        try:
            with urllib.request.urlopen(req, timeout=30) as resp:  # noqa: S310
                out: Json = json.loads(resp.read() or b"{}")
        except urllib.error.HTTPError as err:
            raw_err = err.read() or b"{}"
            try:
                errors = json.loads(raw_err).get("errors", [])
                message = "; ".join(f"{e.get('code')}: {e.get('message')}" for e in errors) or str(err.reason)
            except ValueError:
                message = f"{err.reason}: {raw_err[:80].decode(errors='replace').strip()}"
            raise ApiError(err.code, method, path, message) from None
        return out

    return call


def hostnames() -> list[str]:
    return [f"{label}.{zone}" for zone in ZONES for label in LABELS]


def merge_ingress(ingress: list[Json], wanted: list[str], service: str) -> tuple[list[Json], list[str]]:
    """Insert or update our hostnames just before the catch-all rule (the one without a hostname)."""
    if not ingress or "hostname" in ingress[-1]:
        raise ValueError("tunnel ingress has no catch-all rule at the end; refusing to edit it")
    out = [dict(rule) for rule in ingress]
    changes: list[str] = []
    for host in wanted:
        current = next((r for r in out if r.get("hostname") == host), None)
        if current is None:
            out.insert(len(out) - 1, {"hostname": host, "service": service})
            changes.append(f"tunnel: add {host} -> {service}")
        elif current.get("service") != service:
            changes.append(f"tunnel: {host} service {current.get('service')} -> {service}")
            current["service"] = service
    return out, changes


def waf_rules(zone: str) -> tuple[list[Json], list[Json]]:
    api_host = f"aegispulse-api.{zone}"
    host = f'http.host eq "{api_host}"'
    ratelimit = [
        {
            "description": f"{PREFIX} login rate limit 10/min/IP",
            "expression": f'({host} and http.request.uri.path eq "/v1/auth/login")',
            "action": "block",
            "ratelimit": {
                "characteristics": ["ip.src", "cf.colo.id"],
                "period": 60,
                "requests_per_period": 10,
                "mitigation_timeout": 60,
            },
        },
        {
            "description": f"{PREFIX} webhook rate limit 120/min/IP",
            "expression": f'({host} and starts_with(http.request.uri.path, "/webhooks/"))',
            "action": "block",
            "ratelimit": {
                "characteristics": ["ip.src", "cf.colo.id"],
                "period": 60,
                "requests_per_period": 120,
                "mitigation_timeout": 60,
            },
        },
    ]
    custom = [
        {
            "description": f"{PREFIX} webhooks accept POST only",
            "expression": f'({host} and starts_with(http.request.uri.path, "/webhooks/") '
            'and http.request.method ne "POST")',
            "action": "block",
        }
    ]
    return ratelimit, custom


def merge_rules(existing: list[Json], ours: list[Json]) -> tuple[list[Json], bool]:
    """Keep every rule that is not ours (stripped of read-only fields), then ours; report whether anything changed."""
    keep_keys = ("description", "expression", "action", "action_parameters", "ratelimit", "enabled", "logging", "ref")
    others = [
        {k: r[k] for k in keep_keys if k in r} for r in existing if not str(r.get("description", "")).startswith(PREFIX)
    ]

    def comparable(rule: Json) -> Json:
        out: Json = {k: rule[k] for k in ("description", "expression", "action") if k in rule}
        if "ratelimit" in rule:  # the API adds defaults; compare only the fields we set
            out["ratelimit"] = {k: rule["ratelimit"].get(k) for k in RATELIMIT_KEYS}
        return out

    current_ours = [comparable(r) for r in existing if str(r.get("description", "")).startswith(PREFIX)]
    return others + ours, current_ours != [comparable(r) for r in ours]


@dataclass
class Edge:
    api: Transport
    account: str
    tunnel: str
    apply: bool
    log: Callable[[str], None] = print
    changes: list[str] = field(default_factory=list)

    def _change(self, what: str, method: str, path: str, body: Json) -> None:
        self.changes.append(what)
        if not self.apply:
            self.log(f"[plan] {what}")
            return
        self.api(method, path, body)
        self.log(what)

    def tunnel_ingress(self, reference: str) -> None:
        info = self.api("GET", f"/accounts/{self.account}/cfd_tunnel/{self.tunnel}", None)["result"]
        if not info.get("remote_config"):
            raise ValueError(
                f"tunnel {info.get('name')} is locally managed (config.yml on its host): add the hostnames there"
            )
        path = f"/accounts/{self.account}/cfd_tunnel/{self.tunnel}/configurations"
        config: Json = self.api("GET", path, None)["result"]["config"]
        ref = next((r for r in config.get("ingress", []) if r.get("hostname") == reference), None)
        if ref is None:
            raise ValueError(f"reference hostname {reference} is not on this tunnel; pass --reference-host")
        ingress, changes = merge_ingress(config["ingress"], hostnames(), str(ref["service"]))
        for change in changes:
            self.log(f"  {change}")
        if changes:
            self._change(
                f"tunnel: update ingress ({len(changes)} change(s))",
                "PUT",
                path,
                {"config": config | {"ingress": ingress}},
            )

    def zone_id(self, zone: str) -> str:
        found = self.api("GET", f"/zones?name={zone}", None)["result"]
        if len(found) != 1:
            raise ValueError(f"zone {zone} not visible to this token")
        return str(found[0]["id"])

    def dns(self, zone: str, zid: str) -> None:
        target = f"{self.tunnel}.cfargotunnel.com"
        for label in LABELS:
            name = f"{label}.{zone}"
            records = self.api("GET", f"/zones/{zid}/dns_records?name={name}", None)["result"]
            if not records:
                body = {
                    "type": "CNAME",
                    "name": name,
                    "content": target,
                    "proxied": True,
                    "comment": "AegisPulse MB-11",
                }
                self._change(f"dns: create CNAME {name} -> tunnel (proxied)", "POST", f"/zones/{zid}/dns_records", body)
                continue
            rec = records[0]
            if rec["type"] != "CNAME":
                raise ValueError(f"{name} already has a {rec['type']} record; resolve it by hand")
            if rec["content"] != target or not rec.get("proxied"):
                body = {"type": "CNAME", "name": name, "content": target, "proxied": True}
                self._change(
                    f"dns: point {name} at the tunnel (proxied)", "PATCH", f"/zones/{zid}/dns_records/{rec['id']}", body
                )

    def ruleset(self, zone: str, zid: str, phase: str, ours: list[Json]) -> None:
        path = f"/zones/{zid}/rulesets/phases/{phase}/entrypoint"
        try:
            existing = self.api("GET", path, None)["result"].get("rules", [])
        except ApiError as err:
            if err.status != 404:
                raise
            existing = []
        rules, changed = merge_rules(existing, ours)
        if changed:
            self._change(
                f"waf {zone} {phase}: set {len(ours)} aegispulse rule(s), keep {len(rules) - len(ours)} other(s)",
                "PUT",
                path,
                {"rules": rules},
            )

    def run(self, reference: str) -> None:
        self.tunnel_ingress(reference)
        for zone in ZONES:
            zid = self.zone_id(zone)
            self.dns(zone, zid)
            ratelimit, custom = waf_rules(zone)
            self.ruleset(zone, zid, "http_ratelimit", ratelimit)
            self.ruleset(zone, zid, "http_request_firewall_custom", custom)


def main(argv: list[str] | None = None, environ: Mapping[str, str] = os.environ) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--account-id", required=True)
    parser.add_argument("--tunnel-id", required=True)
    parser.add_argument("--reference-host", default=DEFAULT_REFERENCE, help="existing hostname whose origin to reuse")
    parser.add_argument("--apply", action="store_true", help="make the changes (default: plan only)")
    args = parser.parse_args(argv)
    token = environ.get("CLOUDFLARE_API_TOKEN")
    if not token:
        print("edge: set CLOUDFLARE_API_TOKEN (scoped token, see --help) in the environment", file=sys.stderr)
        return 2
    edge = Edge(http_transport(token), args.account_id, args.tunnel_id, args.apply)
    try:
        edge.run(args.reference_host)
    except (ApiError, ValueError, KeyError) as err:
        print(f"edge: {err}", file=sys.stderr)
        return 1
    verb = "applied" if args.apply else "planned (rerun with --apply)"
    print(f"edge: {len(edge.changes)} change(s) {verb}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
