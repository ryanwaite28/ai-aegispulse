#!/usr/bin/env bash
# PROJECT.md §11 Phase 10 "Rollback drill executed" / §9.6: roll an environment back to the previous release and forward
# again, verifying each step. Uses the release records of this pipeline's deploy job (ci-out/releases/<env>/):
# previous.json (the rollback target deploy.sh found) and latest.json (what it deployed).
#   ci/rollback-drill.sh dev|prod
# Each step: ci/rollback.sh <env> <release> (runtimes only; data stores and migrations untouched, NFR-13), then every
# AegisPulse container image of every Deployment and CronJob must equal that release's digest, and every Deployment must be
# Ready. Prints the duration of both steps.
# Exit: 0 drill passed · 1 a step failed or did not converge · 2 nothing to drill (no previous release, or it runs the same
# digests as the current one, so a rollback would change nothing; never reported as a pass).
set -euo pipefail
cd "$(dirname "$0")/.."
env="${1:-}"
[[ "$env" == dev || "$env" == prod ]] || { echo "usage: $0 dev|prod" >&2; exit 2; }
dir="ci-out/releases/$env"
prev="$dir/previous.json"; cur="$dir/latest.json"
[[ -s "$cur" ]] || { echo "drill: $cur missing (needs this pipeline's deploy:$env artifacts)" >&2; exit 1; }
[[ -s "$prev" ]] || { echo "drill: no previous release recorded by deploy:$env (first deploy?): nothing to drill" >&2; exit 2; }
changed="$(python3 -c '
import json, sys
p, c = (json.load(open(f)) for f in sys.argv[1:3])
print(" ".join(sorted(n for n in c["images"] if p["images"].get(n) != c["images"][n])))' "$prev" "$cur")"
[[ -n "$changed" ]] || { echo "drill: the previous release runs the same digests as the current one: nothing to drill" >&2; exit 2; }
echo "drill [$env]: $(python3 -c 'import json,sys;print(json.load(open(sys.argv[1]))["sha"])' "$prev") <- $(python3 -c 'import json,sys;print(json.load(open(sys.argv[1]))["sha"])' "$cur"); images that differ: $changed"

work="$(mktemp -d)"; trap 'rm -rf "$work"' EXIT; chmod 700 "$work"
# shellcheck source=ci/lib/kube-login.sh
. ci/lib/kube-login.sh
kube_login "$env"   # rollback.sh reuses this KUBECONFIG

verify() { # verify <release.json>: running images == release digests
  kubectl -n "$ns" get deploy,cronjob -o json | python3 -c '
import json, sys
rel = json.load(open(sys.argv[1])); reg = rel["registry"]
want = {f"{reg}/{n}@{d}" for n, d in rel["images"].items()}
bad = []
for o in json.load(sys.stdin)["items"]:
    spec = o["spec"]["template"]["spec"] if o["kind"] == "Deployment" else o["spec"]["jobTemplate"]["spec"]["template"]["spec"]
    for c in spec.get("containers", []) + spec.get("initContainers", []):
        if c["image"].startswith(reg + "/") and c["image"] not in want:
            kind, name, img = o["kind"], o["metadata"]["name"], c["image"].rsplit("/", 1)[-1][:40]
            bad.append(f"{kind}/{name}: {img}")
for b in bad: print(f"  not on release: {b}", file=sys.stderr)
sys.exit(1 if bad else 0)' "$1"
}
step() { # step <label> <release.json>
  local t0=$SECONDS
  ci/rollback.sh "$env" "$2" || { echo "drill: $1 failed" >&2; return 1; }
  verify "$2" || { echo "drill: $1 did not converge on the release digests" >&2; return 1; }
  echo "drill [$env]: $1 OK in $((SECONDS - t0)) s (all Deployments Ready, images match)"
}
step "rollback to previous" "$prev"
step "roll forward to current" "$cur"
echo "drill [$env]: PASS"
