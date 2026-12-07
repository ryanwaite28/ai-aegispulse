#!/usr/bin/env bash
# PROJECT.md §9.2 verify:prod:smoke (ADR-0014, ADR-0026): the prod check after a promotion. Read-only and without any
# application credential: prod is never given test tenants, users or data, and CI holds no prod login.
#   1. the public API answers /livez and /readyz, and the console serves its page (through the edge, as a user);
#   2. the API still refuses a request without a token (401 UNAUTHORIZED), so the edge does not expose it open;
#   3. every AegisPulse container of every Deployment and CronJob runs the digest this pipeline promoted
#      (ci-out/releases/prod/latest.json from deploy:prod), and every Deployment is fully available.
#   ci/smoke-prod.sh
# Env: AEGIS_DEPLOY_SA_TOKEN_PROD (the namespace-scoped deployer, read calls only here); SMOKE_API_URL and
# SMOKE_CONSOLE_URL override the public hosts (tests).
# Exit: 0 passed · 1 a check failed.
set -euo pipefail
cd "$(dirname "$0")/.."
api="${SMOKE_API_URL:-https://aegispulse-api.rmwhs.com}"
console="${SMOKE_CONSOLE_URL:-https://aegispulse.rmwhs.com}"
release="ci-out/releases/prod/latest.json"
[[ -s "$release" ]] || { echo "smoke [prod]: $release missing (needs this pipeline's deploy:prod artifacts)" >&2; exit 1; }
work="$(mktemp -d)"; trap 'rm -rf "$work"' EXIT; chmod 700 "$work"
fail=0
get() { curl -s -m 20 --retry 3 --retry-delay 5 -A aegispulse-ci/1.0 -o "$work/body" -w '%{http_code}' "$1" || true; }
expect() { # expect <label> <url> <status> <text the body must contain>
  local code; code="$(get "$2")"
  if [[ "$code" == "$3" ]] && grep -q -- "$4" "$work/body"; then echo "ok   $1 ($code)"
  else echo "FAIL $1: $2 answered $code, expected $3 containing '$4'" >&2; fail=1; fi
}
expect "api liveness" "$api/livez" 200 '"status":"ok"'
expect "api readiness" "$api/readyz" 200 '"ready":true'
expect "api refuses a request without a token" "$api/v1/cases" 401 '"code":"UNAUTHORIZED"'
expect "console page" "$console/" 200 '<title>AegisPulse</title>'

# shellcheck source=ci/lib/kube-login.sh
. ci/lib/kube-login.sh
kube_login prod
kubectl -n "$ns" get deployments,cronjobs -o json > "$work/workloads.json"
python3 - "$release" "$work/workloads.json" <<'PY' || fail=1
import json, sys

release = json.load(open(sys.argv[1]))
wanted = {f"{release['registry']}/{name}@{digest}" for name, digest in release["images"].items()}
prefix = release["registry"] + "/"
bad, checked, deployments = [], 0, 0
for item in json.load(open(sys.argv[2]))["items"]:
    kind, name = item["kind"], item["metadata"]["name"]
    spec = item["spec"]["jobTemplate"]["spec"]["template"]["spec"] if kind == "CronJob" else item["spec"]["template"]["spec"]
    for container in [*spec.get("containers", []), *spec.get("initContainers", [])]:
        if container["image"].startswith(prefix):
            checked += 1
            if container["image"] not in wanted:
                bad.append(f"{kind}/{name}: {container['name']} runs an image that is not in the promoted release")
    if kind == "Deployment":
        deployments += 1
        want, status = item["spec"].get("replicas", 1), item.get("status", {})
        if status.get("availableReplicas", 0) != want or status.get("updatedReplicas", 0) != want:
            bad.append(f"Deployment/{name}: {status.get('availableReplicas', 0)} of {want} available and current")
if not checked or not deployments:
    bad.append("no AegisPulse workload found in the namespace")
for line in bad:
    print("FAIL " + line, file=sys.stderr)
if not bad:
    print(f"ok   {checked} containers run the promoted digests of {release['sha']}; {deployments} Deployments available")
sys.exit(1 if bad else 0)
PY
if [[ $fail -ne 0 ]]; then echo "smoke [prod]: FAILED" >&2; exit 1; fi
echo "smoke [prod]: passed"
