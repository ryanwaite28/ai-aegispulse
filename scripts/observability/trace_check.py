"""PROJECT.md §11 Phase 18 / NFR-07 trace completeness: work caused by a request joins that request's trace tree.

For each correlation id the check reads OpenObserve:
1. the log records carrying that correlation id (every runtime ships them over OTLP, slice 18g) and the trace ids
   they name;
2. the spans of each of those traces: exactly one root, the root is a SERVER span (an inbound request: the gateway,
   a webhook, a probe), and no orphan (a span whose parent is not in the trace).
A correlation id may span several client requests (an upload's init and complete share the file's correlation id),
so it may hold several trees, each rooted in its own request. A trace whose root is a consumer, producer or
background span means an asynchronous hop started a new trace instead of continuing the request's: that fails.

  uv run python scripts/observability/trace_check.py CORRELATION_ID...          # explicit ids
  uv run python scripts/observability/trace_check.py --recent 15                # every id logged in the last 15 min

Local compose only for now: the OpenObserve login is read in memory from the resolved compose config and never
printed (as scripts/dev/dlq_alert_check.py). Telemetry is batched, so the check retries for --wait seconds before it
reports a failure.
Exit: 0 every id passes · 1 an id has a trace not rooted in a request, an orphan, or no trace · 2 query failed.
"""

import argparse
import json
import sys
import time
import urllib.error
import urllib.request
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "dev"))
from dlq_alert_check import O2, o2_auth

ORG = "default"
STREAM = "default"  # local: logs and traces both land in org default, stream default


class QueryError(Exception):
    pass


def search(auth: str, kind: str, sql: str, minutes: int, size: int = 1000) -> list[dict[str, Any]]:
    now = int(time.time() * 1_000_000)
    body = {"query": {"sql": sql, "start_time": now - minutes * 60_000_000, "end_time": now + 60_000_000, "size": size}}
    # Fixed local OpenObserve URL (O2), never caller input.
    req = urllib.request.Request(  # noqa: S310
        f"{O2}/api/{ORG}/_search?type={kind}",
        data=json.dumps(body).encode(),
        method="POST",
        headers={"Authorization": "Basic " + auth, "Content-Type": "application/json"},
    )
    try:
        with urllib.request.urlopen(req, timeout=30) as resp:  # noqa: S310
            hits: list[dict[str, Any]] = json.loads(resp.read()).get("hits", [])
            return hits
    except (urllib.error.URLError, json.JSONDecodeError) as e:
        raise QueryError(f"{kind} query failed: {e}") from e


def quote(value: str) -> str:
    if not all(c.isalnum() or c in "-_:." for c in value):
        raise ValueError(f"unexpected characters in {value!r}")
    return f"'{value}'"


SERVER = "2"  # OTLP span kind as OpenObserve stores it


@dataclass
class Tree:
    trace_id: str
    spans: int = 0
    roots: list[str] = field(default_factory=list)  # "service operation (kind)"
    orphans: list[str] = field(default_factory=list)
    services: list[str] = field(default_factory=list)
    server_root: bool = False

    @property
    def ok(self) -> bool:
        return self.spans > 0 and len(self.roots) == 1 and self.server_root and not self.orphans

    def describe(self) -> str:
        text = f"{self.trace_id[:12]}… {self.spans} spans, root {', '.join(self.roots) or 'none'}"
        if self.orphans:
            text += f", orphans in {', '.join(sorted(set(self.orphans)))}"
        return text + ": " + " → ".join(self.services)


@dataclass
class Result:
    correlation_id: str
    trees: list[Tree] = field(default_factory=list)

    @property
    def ok(self) -> bool:
        return bool(self.trees) and all(t.ok for t in self.trees)

    def line(self) -> str:
        head = f"{'ok  ' if self.ok else 'FAIL'} {self.correlation_id}: {len(self.trees)} tree(s)"
        if not self.trees:
            return head + " (no trace id in the logs)"
        return head + "".join(f"\n       {'ok' if t.ok else '!!'} {t.describe()}" for t in self.trees)


def tree(auth: str, trace_id: str, minutes: int) -> Tree:
    out = Tree(trace_id)
    spans = search(
        auth,
        "traces",
        # Values pass quote() (an allowlist of id characters); OpenObserve's search API takes SQL text only.
        f"SELECT span_id, reference_parent_span_id AS parent, service_name, operation_name, span_kind, start_time "  # noqa: S608
        f'FROM "{STREAM}" WHERE trace_id = {quote(trace_id)} ORDER BY start_time',
        minutes,
    )
    ids = {str(s["span_id"]) for s in spans}
    out.spans = len(spans)
    for s in spans:
        service = str(s.get("service_name"))
        if service not in out.services:
            out.services.append(service)
        parent = s.get("parent")
        if not parent:
            kind = str(s.get("span_kind"))
            out.roots.append(f"{service} {s.get('operation_name')} (kind {kind})")
            out.server_root = kind == SERVER
        elif parent not in ids:
            out.orphans.append(service)
    return out


def check(auth: str, correlation_id: str, minutes: int) -> Result:
    logs = search(
        auth,
        "logs",
        # Values pass quote() (an allowlist of id characters); OpenObserve's search API takes SQL text only.
        f'SELECT coalesce(traceid, trace_id) AS t FROM "{STREAM}" WHERE correlationid = {quote(correlation_id)} '  # noqa: S608
        "GROUP BY t",
        minutes,
    )
    trace_ids = sorted({str(r["t"]) for r in logs if isinstance(r.get("t"), str) and str(r["t"]).strip("0")})
    return Result(correlation_id, [tree(auth, t, minutes) for t in trace_ids])


def recent_ids(auth: str, minutes: int) -> list[str]:
    rows = search(
        auth,
        "logs",
        # The stream name is a constant; OpenObserve's search API takes SQL text only.
        f'SELECT correlationid AS c FROM "{STREAM}" WHERE correlationid IS NOT NULL GROUP BY c',  # noqa: S608
        minutes,
        size=500,
    )
    return sorted(str(r["c"]) for r in rows if r.get("c"))


def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("ids", nargs="*", help="correlation ids to check")
    p.add_argument("--recent", type=int, metavar="MIN", help="check every correlation id logged in the last MIN min")
    p.add_argument("--minutes", type=int, default=60, help="search window (default 60)")
    p.add_argument("--wait", type=int, default=30, help="seconds to keep retrying a failing id (batched export)")
    args = p.parse_args(argv)
    auth = o2_auth()
    try:
        ids = list(args.ids) or (recent_ids(auth, args.recent) if args.recent else [])
        if not ids:
            p.error("give correlation ids or --recent MIN")
        failed = 0
        for cid in ids:
            deadline = time.monotonic() + args.wait
            result = check(auth, cid, args.minutes)
            while not result.ok and time.monotonic() < deadline:
                time.sleep(3)
                result = check(auth, cid, args.minutes)
            print(result.line())
            failed += 0 if result.ok else 1
    except QueryError as e:
        print(f"trace-check: {e}", file=sys.stderr)
        return 2
    print(f"trace-check: {len(ids) - failed}/{len(ids)} correlation ids: every trace rooted in a request, no orphans")
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
