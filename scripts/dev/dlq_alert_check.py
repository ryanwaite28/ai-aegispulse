"""Local equivalent of the OpenObserve alerts as code (deploy/observability/alerts/*.json; FR-MSG-04, §9.7).

Evaluates each alert against the local OpenObserve (http://localhost:5080) as the scheduled alert would: PromQL alerts
through the Prometheus query API with their promql_condition, SQL (log) alerts through the search API over their
period, with env = 'local' and the org's `default` logs stream. A query OpenObserve refuses is an error (exit 2), so
every shipped query is checked for validity. The local stack ships no RabbitMQ metrics to OpenObserve, so
aegispulse-dlq-depth falls back to the broker itself (rabbitmqctl, current depth of every *.dlq queue); alerts on
Kubernetes metrics (kube_*) do not apply locally and are listed as such.

    uv run python scripts/dev/dlq_alert_check.py [--only PREFIX]   # make check-alerts / make check-dlq-alert

Exit codes: 0 = nothing firing, 1 = at least one alert would fire, 2 = could not evaluate.
The OpenObserve login is read from the resolved compose config in memory and never printed.
"""

import argparse
import base64
import glob
import json
import operator
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parents[2]
ALERTS = ROOT / "deploy/observability/alerts"
LOCAL_ENV = "local"
LOCAL_LOGS_STREAM = "default"
COMPOSE = ["docker", "compose", "--env-file", ".env", "-f", "deploy/compose/docker-compose.yml"]
O2 = "http://localhost:5080"
VHOST = "aegispulse-local"
OPS = {">": operator.gt, ">=": operator.ge, "<": operator.lt, "<=": operator.le, "=": operator.eq}


def o2_auth() -> str:
    config = json.loads(
        subprocess.run([*COMPOSE, "config", "--format", "json"], cwd=ROOT, capture_output=True, check=True).stdout
    )
    env = config["services"]["openobserve"]["environment"]
    return base64.b64encode(f"{env['ZO_ROOT_USER_EMAIL']}:{env['ZO_ROOT_USER_PASSWORD']}".encode()).decode()


def promql(auth: str, query: str) -> list[dict[str, Any]]:
    url = f"{O2}/api/default/prometheus/api/v1/query?query={urllib.parse.quote(query)}"
    request = urllib.request.Request(url, headers={"Authorization": f"Basic {auth}"})  # noqa: S310 — fixed local URL
    with urllib.request.urlopen(request, timeout=15) as response:  # noqa: S310
        body = json.loads(response.read())
    if body.get("status") != "success":
        raise RuntimeError(f"promql query failed: {body.get('error', body)}")
    result: list[dict[str, Any]] = body["data"]["result"]
    return result


def sql_rows(auth: str, sql: str, minutes: int) -> int:
    """Rows the log alert's query returns over its period (the alert fires on at least `threshold` rows)."""
    end = int(time.time() * 1_000_000)
    body = {"query": {"sql": sql, "start_time": end - minutes * 60_000_000, "end_time": end, "from": 0, "size": 100}}
    request = urllib.request.Request(  # noqa: S310 — fixed local URL
        f"{O2}/api/default/_search?type=logs",
        data=json.dumps(body).encode(),
        headers={"Authorization": f"Basic {auth}", "Content-Type": "application/json"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(request, timeout=15) as response:  # noqa: S310
            result = json.loads(response.read())
    except urllib.error.HTTPError as e:
        raise RuntimeError(f"search failed: HTTP {e.code} {e.read()[:200].decode(errors='replace')}") from None
    return len(result.get("hits", []))


def load_alerts(only: str | None) -> list[dict[str, Any]]:
    alerts: list[dict[str, Any]] = []
    for path in sorted(glob.glob(str(ALERTS / "*.json"))):
        alerts.extend(json.loads(Path(path).read_text())["alerts"])
    return [a for a in alerts if only is None or a["name"].startswith(only)]


def evaluate(auth: str, alert: dict[str, Any]) -> tuple[list[Any], str, str]:
    """(firing hits, the values seen, where they came from)."""
    cond = alert["query_condition"]
    if cond["type"] == "sql":
        sql = cond["sql"].replace("{env}", LOCAL_ENV).replace("{logs_stream}", LOCAL_LOGS_STREAM)
        trigger = alert["trigger_condition"]
        rows = sql_rows(auth, sql, int(trigger["period"]))
        hits: list[Any] = [rows] if OPS[trigger["operator"]](rows, trigger["threshold"]) else []
        return hits, f"{rows} matching record(s) in {trigger['period']} min", "OpenObserve logs"
    check = cond["promql_condition"]
    compare = OPS[check["operator"]]
    series = promql(auth, cond["promql"])
    if series:
        hits = [(s["metric"], float(s["value"][1])) for s in series if compare(float(s["value"][1]), check["value"])]
        values = ", ".join(f"{s['metric'] or 'total'}={float(s['value'][1]):g}" for s in series)
        return hits, values, "OpenObserve"
    if alert["stream_name"] == "rabbitmq_queue_messages_ready":
        depths = dlq_depths()
        hits = [({"queue": q}, float(d)) for q, d in depths.items() if compare(d, check["value"])]
        values = ", ".join(f"{q}={d}" for q, d in sorted(depths.items()) if d) or "every *.dlq empty"
        return hits, values, "rabbitmqctl (no RabbitMQ metrics in local OpenObserve)"
    return [], "no samples yet", "OpenObserve"


def dlq_depths() -> dict[str, int]:
    out = subprocess.run(
        [*COMPOSE, "exec", "-T", "rabbitmq", "rabbitmqctl", "-q", "-p", VHOST, "list_queues", "name", "messages_ready"],
        cwd=ROOT,
        capture_output=True,
        check=True,
        text=True,
    ).stdout
    depths: dict[str, int] = {}
    for line in out.splitlines():
        parts = line.split()
        if len(parts) == 2 and parts[0].endswith(".dlq") and parts[1].isdigit():
            depths[parts[0]] = int(parts[1])
    return depths


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--only", help="evaluate only the alerts whose name starts with this")
    args = parser.parse_args(argv)
    try:
        auth = o2_auth()
    except (subprocess.CalledProcessError, KeyError) as e:
        print(f"alert-check: cannot read the local OpenObserve login from compose: {type(e).__name__}")
        return 2
    firing = False
    for alert in load_alerts(args.only):
        if alert["stream_name"].startswith("kube_"):
            print(f"{alert['name']}: n/a — Kubernetes metrics do not exist locally")
            continue
        try:
            hits, values, source = evaluate(auth, alert)
        except (urllib.error.URLError, RuntimeError) as e:
            print(f"{alert['name']}: cannot query OpenObserve ({e})")
            return 2
        state = "FIRING" if hits else "ok"
        firing = firing or bool(hits)
        cond = alert["query_condition"]
        rule = (
            f"{cond['promql_condition']['operator']} {cond['promql_condition']['value']:g}"
            if cond["type"] == "promql"
            else f"{alert['trigger_condition']['operator']} {alert['trigger_condition']['threshold']} record(s)"
        )
        print(f"{alert['name']}: {state} — {rule} via {source}: {values}")
    return 1 if firing else 0


if __name__ == "__main__":
    sys.exit(main())
