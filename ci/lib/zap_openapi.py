"""Scope guard for the dev ZAP API scan (ci/scan-zap.sh, ADR-0014: no active DAST against prod).

The public OpenAPI document lists every server (local, dev, prod). ZAP's importer queues each operation against
each listed server, so pipeline 223's dev scan sent 80 unauthenticated, unthrottled requests to the prod hostname
(prod had no workloads; every answer was the ingress 404). Two guards:

  pin    fetch <api>/v1/openapi.json, keep only <api> as the server, write the file ZAP imports
  check  fail when a ZAP JSON report names a site whose host is not one of the allowed hosts

  zap_openapi.py pin <api-base-url> <out.json>
  zap_openapi.py check <allowed-host>[,<allowed-host>...] <report.json>...
Exit: 0 ok · 1 out-of-scope site or unusable document.
"""

import json
import sys
import urllib.parse
import urllib.request
from collections.abc import Iterable, Mapping

UA = "aegispulse-ci/1.0"  # Cloudflare (error 1010) blocks the default Python-urllib agent


def pin_servers(doc: Mapping[str, object], base: str) -> dict[str, object]:
    """The same document with exactly one server, the scanned base URL."""
    if not isinstance(doc.get("paths"), dict) or not doc["paths"]:
        raise ValueError("not an OpenAPI document with paths")
    return {**doc, "servers": [{"url": base.rstrip("/"), "description": "scan target (pinned)"}]}


def out_of_scope(reports: Iterable[Mapping[str, object]], allowed_hosts: set[str]) -> list[str]:
    """Every site in the reports whose host is not allowed."""
    bad: list[str] = []
    for report in reports:
        sites = report.get("site") or []
        if not isinstance(sites, list):
            continue
        for site in sites:
            name = str(site.get("@name", "")) if isinstance(site, dict) else ""
            host = (urllib.parse.urlsplit(name).hostname or "").lower()
            if host not in allowed_hosts:
                bad.append(name)
    return bad


def _fetch(url: str) -> dict[str, object]:
    if urllib.parse.urlsplit(url).scheme != "https":
        raise ValueError("the scan target must be https")
    req = urllib.request.Request(url, headers={"User-Agent": UA})  # noqa: S310
    with urllib.request.urlopen(req, timeout=30) as r:  # noqa: S310 (scheme checked above)
        loaded: object = json.load(r)
    if not isinstance(loaded, dict):
        raise ValueError("the OpenAPI document is not an object")
    return loaded


def main(argv: list[str]) -> int:
    if len(argv) >= 3 and argv[0] == "pin":
        base, out = argv[1], argv[2]
        try:
            doc = pin_servers(_fetch(base.rstrip("/") + "/v1/openapi.json"), base)
        except (OSError, ValueError) as err:
            print(f"zap: cannot prepare the OpenAPI document: {err}", file=sys.stderr)
            return 1
        with open(out, "w", encoding="utf-8") as f:
            json.dump(doc, f)
        print(f"zap: OpenAPI document pinned to {base} ({len(doc['paths'])} paths)")  # type: ignore[arg-type]
        return 0
    if len(argv) >= 3 and argv[0] == "check":
        allowed = {h.strip().lower() for h in argv[1].split(",") if h.strip()}
        reports: list[dict[str, object]] = []
        for path in argv[2:]:
            with open(path, encoding="utf-8") as f:
                reports.append(json.load(f))
        bad = out_of_scope(reports, allowed)
        names = ", ".join(sorted(allowed))
        for site in bad:
            print(f"zap: OUT OF SCOPE: the scan reached {site} (allowed: {names})", file=sys.stderr)
        return 1 if bad else 0
    print(__doc__, file=sys.stderr)
    return 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
