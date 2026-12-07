#!/usr/bin/env bash
# PROJECT.md §9.2 deploy:{dev,prod} (Phase 10b): deploy the digests this pipeline built (ci-out/digests, ADR-0022) with the
# namespace-scoped CI deployer (MB-07 Role; token from MB-12). Same order as the k3d deploy (scripts/dev/k3d.sh):
#   shared objects → InfisicalSecrets (wait ReadyToSyncSecrets) → data stores + NetworkPolicies (rollout) →
#   pre-rollout Jobs in §5.3 order (delete previous → apply → wait complete) → runtimes/CronJobs/edge →
#   registry bootstrap Job (idempotent) → rollout status → release record.
# A failed rollout re-applies the previous release (ci/rollback.sh, §9.6); migrations are forward-only (NFR-13).
#   ci/deploy.sh dev|prod          DEPLOY_RENDER_ONLY=1: pin + render + guards only (no cluster), DEPLOY_RENDER_OUT=<file>
# Env: AEGIS_DEPLOY_SA_TOKEN_DEV | AEGIS_DEPLOY_SA_TOKEN_PROD (masked, protected; MB-12), optional K8S_API_SERVER,
# K8S_CA_CERT (defaults: in-cluster API and the job pod's CA), COSIGN_PUBLIC_KEY (required; Infisical /ci), GitLab predefined
# CI_* variables. The token is written to a 0600 kubeconfig only; it never appears in argv or output.
set -euo pipefail
cd "$(dirname "$0")/.."
env="${1:-}"
[[ "$env" == dev || "$env" == prod ]] || { echo "usage: $0 dev|prod" >&2; exit 2; }
sha="${CI_COMMIT_SHORT_SHA:-$(git rev-parse --short HEAD)}"
registry="${CI_REGISTRY_IMAGE:-registry.rmwhs.com/apps/aegispulse}"
work="$(mktemp -d)"; trap 'rm -rf "$work"' EXIT; chmod 700 "$work"
# --- 1. image digests, pinned into a copy of the overlay. dev: this pipeline's plan/build artifacts. prod: only the
# digest set dev verified for this commit, from its signed promotion record (ADR-0026); whatever a job passed in
# ci-out/digests is replaced, and without a valid record nothing is deployed.
if [[ "$env" == prod && "${DEPLOY_RENDER_ONLY:-0}" != 1 ]]; then
  ci/release-record.sh fetch dev
fi
cp -R deploy/k8s "$work/k8s"
overlay="$work/k8s/overlays/$env"
declare -A digest=()
while IFS=$'\t' read -r name _; do
  [[ -z "$name" || "$name" == \#* ]] && continue
  f="ci-out/digests/$name"
  [[ -s "$f" ]] || { echo "deploy: missing digest for $name ($f): no reusable image and build:images did not run for this commit; re-run the pipeline with FULL_PIPELINE=1" >&2; exit 1; }
  digest[$name]="$(tr -d '[:space:]' < "$f")"
  [[ "${digest[$name]}" =~ ^sha256:[0-9a-f]{64}$ ]] || { echo "deploy: malformed digest for $name" >&2; exit 1; }
  (cd "$overlay" && kustomize edit set image "aegispulse-$name=$registry/$name@${digest[$name]}")
done < ci/images.tsv
kustomize build "$overlay" > "$work/render.yaml"
# shellcheck source=ci/lib/config-hash.sh
. ci/lib/config-hash.sh
stamp_config_hash "$overlay" "$work/render.yaml"
if grep -q 'pending-ci' "$work/render.yaml" || grep -E "image: $registry/[a-z-]+:" "$work/render.yaml" >/dev/null; then
  echo "deploy: render still has unpinned AegisPulse images" >&2; exit 1
fi

if [[ "${DEPLOY_RENDER_ONLY:-0}" == 1 ]]; then # offline check: pinning + render guard, no cluster access
  cp "$work/render.yaml" "${DEPLOY_RENDER_OUT:-/dev/null}"
  echo "deploy [$env]: render-only OK (${#digest[@]} images pinned)"; exit 0
fi
# --- 2. signatures (§9.2 step 2, MB-13): every digest must carry a valid signature from the project key, in dev and
# prod alike. The public key comes from Infisical /ci via ci/lib/infisical_secrets.py (the CI job wraps this script).
[[ -n "${COSIGN_PUBLIC_KEY:-}" ]] \
  || { echo "deploy: COSIGN_PUBLIC_KEY unavailable (Infisical /ci, MB-13); refusing to deploy unverified images" >&2; exit 1; }
# shellcheck source=ci/lib/cosign.sh
. ci/lib/cosign.sh
cosign_login
for name in "${!digest[@]}"; do
  cosign verify "${COSIGN_VERIFY_FLAGS[@]}" --key env://COSIGN_PUBLIC_KEY "$registry/$name@${digest[$name]}" >/dev/null 2>&1 \
    || { echo "deploy: signature check failed for $name (unsigned, or not signed with the project key)" >&2; exit 1; }
done
echo "deploy: ${#digest[@]} image signatures verified"

# shellcheck source=ci/lib/kube-login.sh
. ci/lib/kube-login.sh
kube_login "$env"
k() { kubectl -n "$ns" "$@"; }

# --- previous release, for automatic rollback: the deploy job of the last fully successful pipeline of this ref
# (GitLab serves artifacts from successful pipelines only, so a release whose verification failed is skipped).
# prod: always the release line, also when a v* tag deploys.
previous_ref="${CI_COMMIT_REF_NAME:-}"; [[ "$env" == prod ]] && previous_ref=main
if [[ -n "${CI_JOB_TOKEN:-}" && -n "${CI_API_V4_URL:-}" ]]; then
  curl -fsS -A aegispulse-ci/1.0 -H "JOB-TOKEN: $CI_JOB_TOKEN" -o "$work/previous.json" \
    "$CI_API_V4_URL/projects/$CI_PROJECT_ID/jobs/artifacts/$previous_ref/raw/ci-out/releases/$env/latest.json?job=deploy:$env" \
    2>/dev/null || rm -f "$work/previous.json"
fi
[[ -f "$work/previous.json" ]] && echo "deploy: previous release found (rollback target)" || echo "deploy: no previous release (first deploy)"

apply() { kubectl apply -f "$work/render.yaml" "$@" >/dev/null; }

# --- 3. shared objects, then secrets synced from Infisical
apply -l '!app.kubernetes.io/component'
apply -l app.kubernetes.io/component=secrets
for is in $(k get infisicalsecrets -o name); do
  k wait --for=condition=secrets.infisical.com/ReadyToSyncSecrets "$is" --timeout=180s >/dev/null || {
    echo "deploy: $is did not sync:" >&2
    k get "$is" -o jsonpath='{range .status.conditions[*]}{.type}={.status}: {.message}{"\n"}{end}' >&2; exit 1; }
done
echo "deploy: $(k get infisicalsecrets -o name | wc -l | tr -d ' ') InfisicalSecrets synced"

# --- 4. data stores and network policies
apply -l app.kubernetes.io/component=datastore
apply -l app.kubernetes.io/component=networkpolicy
for s in postgres mongo redis objectstore; do
  k rollout status "statefulset/aegispulse-$s" --timeout="${ROLLOUT_TIMEOUT:-900s}" >/dev/null
done
echo "deploy: data stores ready"

# --- 5. pre-rollout Jobs (§5.3); Job pod templates are immutable, so each run replaces the previous Job
run_job() {
  k delete job "$1" --ignore-not-found --wait=true >/dev/null
  apply -l "app.kubernetes.io/name=$1"
  # Timeouts allow first pulls through Cloudflare (pipeline 95: 7 min to pull the migrate image, ~2 Mbps).
  if ! k wait --for=condition=complete "job/$1" --timeout="${JOB_TIMEOUT:-1800s}" >/dev/null; then
    echo "deploy: job $1 did not complete:" >&2
    k get events --field-selector "involvedObject.kind=Pod" --sort-by=.lastTimestamp 2>/dev/null |
      grep -E "$1|Pulling|Pulled|Failed|BackOff" | tail -n 8 >&2 || true
    k logs "job/$1" --tail=40 >&2 || true; exit 1
  fi
  echo "deploy: job $1 complete"
}
# The Jobs' ServiceAccounts only: a label selector would also create the migrate-postgres Job early (first dev deploy,
# pipeline 92, started it before the topology Job), so apply just the ServiceAccount documents.
python3 -c '
import re, sys
for doc in open(sys.argv[1]).read().split("\n---\n"):
    if re.search(r"^kind: ServiceAccount$", doc, re.M) and re.search(r"^  name: aegispulse-(jobs|migrate)$", doc, re.M):
        print("---"); print(doc)' "$work/render.yaml" | kubectl apply -f - >/dev/null
run_job aegispulse-mongo-rs-init
run_job aegispulse-topology
run_job aegispulse-migrate-postgres
run_job aegispulse-migrate-mongo
run_job aegispulse-buckets

# --- 6. runtimes, CronJobs, edge; then the platform-admin bootstrap (idempotent: CREATED once, then NOOP)
apply -l 'app.kubernetes.io/component notin (migration,datastore)'
run_job aegispulse-registry-bootstrap
failed=()
for d in $(k get deploy -o name); do
  k rollout status "$d" --timeout="${ROLLOUT_TIMEOUT:-900s}" >/dev/null || failed+=("$d")
done
if [[ ${#failed[@]} -gt 0 ]]; then
  echo "deploy: not ready: ${failed[*]}" >&2
  k get pods -o wide >&2 || true
  if [[ -f "$work/previous.json" ]]; then
    echo "deploy: rolling back to the previous release" >&2
    ci/rollback.sh "$env" "$work/previous.json" || true
  fi
  exit 1
fi

# --- 7. release record (§9.2 step 7): the digests dev verified are the ones prod promotes
mkdir -p "ci-out/releases/$env"
python3 - "$env" "$sha" "$registry" > "ci-out/releases/$env/$sha.json" <<PY
import json, sys
env, sha, registry = sys.argv[1:4]
images = {$(for n in "${!digest[@]}"; do printf '"%s": "%s", ' "$n" "${digest[$n]}"; done)}
print(json.dumps({"env": env, "sha": sha, "registry": registry, "images": dict(sorted(images.items()))}, indent=2))
PY
cp "ci-out/releases/$env/$sha.json" "ci-out/releases/$env/latest.json"
# the rollback target this deploy found, kept for the rollback drill (ci/rollback-drill.sh)
[[ -f "$work/previous.json" ]] && cp "$work/previous.json" "ci-out/releases/$env/previous.json"
k get pods -o wide
echo "deploy [$env]: $sha deployed (${#digest[@]} images, release ci-out/releases/$env/$sha.json)"
