"""Post an evaluation report to data-intel ``recordEvalRun`` (FR-EVAL-02) through the gateway: one
``POST /v1/intel/eval-runs`` per component, with a PLATFORM_ADMIN bearer token read from a file (never printed).

Runs are idempotent by (runKey, component): data-intel answers 201 for a new run and 200 for one already recorded, so a
report can be posted again safely. A degraded self-test run and a run without a real commit are never posted: they
would put a deliberately broken or unattributable measurement into the history.

    uv run python -m eval.runner.post REPORT.json --url https://gateway.example --token-file FILE
"""

import argparse
import json
import re
import sys
import urllib.error
import urllib.request
from collections.abc import Mapping, Sequence
from pathlib import Path
from typing import Any

ROUTE = "/v1/intel/eval-runs"
TIMEOUT_S = 15
_SHA = re.compile(r"[0-9a-f]{7,40}")
_PLACEHOLDER = re.compile(r"0+")


class PostError(Exception):
    pass


def records(report: Mapping[str, Any]) -> list[dict[str, Any]]:
    """The ``EvalRunInput`` bodies of a report, or PostError when the report must not be posted."""
    if report.get("degraded"):
        raise PostError("a degraded self-test run is never posted")
    sha = str(report.get("gitSha", ""))
    if not _SHA.fullmatch(sha) or _PLACEHOLDER.fullmatch(sha):
        raise PostError(f"no commit to attribute the run to (gitSha {sha!r}); pass --git-sha")
    return [
        {
            "runKey": report["runKey"],
            "gitSha": sha,
            "datasetVersion": report["datasetVersion"],
            "component": c["component"],
            "componentVersion": c["componentVersion"],
            "metrics": c["metrics"],
            "passed": c["passed"],
        }
        for c in report["components"]
    ]


def post_report(report: Mapping[str, Any], base_url: str, token: str) -> list[tuple[str, int]]:
    """(component, HTTP status) per record; PostError on any answer other than 200/201."""
    out: list[tuple[str, int]] = []
    url = base_url.rstrip("/") + ROUTE
    if not url.startswith(("https://", "http://")):
        raise PostError("the gateway URL must be http(s)")
    for body in records(report):
        req = urllib.request.Request(  # noqa: S310
            # the scheme is checked above
            url,
            data=json.dumps(body).encode(),
            method="POST",
            headers={"authorization": f"Bearer {token}", "content-type": "application/json"},
        )
        try:
            with urllib.request.urlopen(req, timeout=TIMEOUT_S) as res:  # noqa: S310
                # the scheme is checked above
                status = int(res.status)
        except urllib.error.HTTPError as e:
            raise PostError(f"{body['component']}: the gateway answered {e.code}") from None
        except urllib.error.URLError as e:
            raise PostError(f"{body['component']}: the gateway is unreachable ({e.reason})") from None
        if status not in (200, 201):
            raise PostError(f"{body['component']}: the gateway answered {status}")
        out.append((body["component"], status))
    return out


def read_token(path: Path) -> str:
    token = path.read_text().strip()
    if not token:
        raise PostError(f"{path} holds no token")
    return token


def main(argv: Sequence[str]) -> int:
    parser = argparse.ArgumentParser(prog="eval.runner.post", description=__doc__.splitlines()[0])
    parser.add_argument("report", type=Path)
    parser.add_argument("--url", required=True, help="gateway base URL")
    parser.add_argument("--token-file", type=Path, required=True, help="file holding a PLATFORM_ADMIN access token")
    args = parser.parse_args(argv[1:])
    try:
        posted = post_report(json.loads(args.report.read_text()), args.url, read_token(args.token_file))
    except PostError as e:
        print(f"eval post: {e}", file=sys.stderr)
        return 1
    for component, status in posted:
        print(f"eval post [{component}]: {'recorded' if status == 201 else 'already recorded'}")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
