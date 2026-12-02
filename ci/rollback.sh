#!/usr/bin/env bash
# PROJECT.md §9.6: re-apply a previous release's digest set to the runtimes (Deployments, CronJobs). Data stores, Jobs and
# migrations are untouched: migrations are forward-only and backward-compatible (NFR-13).
#   ci/rollback.sh dev|prod <release.json>     (a ci-out/releases/<env>/<sha>.json from an earlier deploy job)
# Called by ci/deploy.sh on a failed rollout (reusing its login), or on its own (manual job) with the deployer token.
set -euo pipefail
cd "$(dirname "$0")/.."
env="${1:-}"; release="${2:-}"
[[ ( "$env" == dev || "$env" == prod ) && -s "$release" ]] || { echo "usage: $0 dev|prod <release.json>" >&2; exit 2; }
work="$(mktemp -d)"; trap 'rm -rf "$work"' EXIT; chmod 700 "$work"
python3 - "$release" "$env" > "$work/images.tsv" <<'PY'
import json, re, sys
r = json.load(open(sys.argv[1]))
if r.get("env") != sys.argv[2]:
    sys.exit(f"rollback: release is for {r.get('env')}, not {sys.argv[2]}")
for name, digest in r["images"].items():
    if not re.fullmatch(r"sha256:[0-9a-f]{64}", digest) or not re.fullmatch(r"[a-z-]+", name):
        sys.exit(f"rollback: malformed entry {name}")
    print(f"{name}\t{r['registry']}/{name}@{digest}")
PY
if [[ -z "${KUBECONFIG:-}" || ! -s "${KUBECONFIG:-/nonexistent}" ]]; then
  # shellcheck source=ci/lib/kube-login.sh
  . ci/lib/kube-login.sh
  kube_login "$env"
else
  case "$env" in dev) ns=aegispulse-dev ;; prod) ns=aegispulse ;; esac
fi
cp -R deploy/k8s "$work/k8s"
overlay="$work/k8s/overlays/$env"
while IFS=$'\t' read -r name ref; do (cd "$overlay" && kustomize edit set image "aegispulse-$name=$ref"); done < "$work/images.tsv"
kustomize build "$overlay" > "$work/render.yaml"
# shellcheck source=ci/lib/config-hash.sh
. ci/lib/config-hash.sh
stamp_config_hash "$overlay" "$work/render.yaml"
kubectl apply -f "$work/render.yaml" -l 'app.kubernetes.io/component notin (migration,datastore,secrets)' >/dev/null
fail=0
for d in $(kubectl -n "$ns" get deploy -o name); do
  kubectl -n "$ns" rollout status "$d" --timeout="${ROLLOUT_TIMEOUT:-900s}" >/dev/null || { echo "rollback: $d not ready" >&2; fail=1; }
done
sha="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["sha"])' "$release")"
if [[ $fail -ne 0 ]]; then echo "rollback [$env]: incomplete" >&2; exit 1; fi
echo "rollback [$env]: release $sha restored"
