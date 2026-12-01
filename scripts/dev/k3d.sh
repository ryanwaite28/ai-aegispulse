#!/usr/bin/env bash
# k3d parity cluster for deploy/k8s/overlays/k3d-local (spec docs/specs/phase-09a-k8s-manifests.md).
#   scripts/dev/k3d.sh up     create the cluster (1 server = compute/worker, 1 agent = tainted storage node, like
#                             ADR-0015), import local images, start a k3d-only broker, apply Secrets from .env, the data
#                             stores, the pre-rollout Jobs in order, then every runtime, and wait for them to be Ready
#   scripts/dev/k3d.sh smoke  port-forward the gateway and console and check /readyz, JWKS and the console page
#   scripts/dev/k3d.sh down   delete the cluster
# After `k3d cluster stop/start`, run `up` again: the k3d-only broker keeps no state, so its users and grants are re-created.
# Never touches ~/.kube/config: the kubeconfig lives in ~/.cache/aegispulse/k3d-kubeconfig.
set -euo pipefail
root="$(cd "$(dirname "$0")/../.." && pwd)"
cluster=aegispulse-local
ns=aegispulse-local
export KUBECONFIG="${XDG_CACHE_HOME:-$HOME/.cache}/aegispulse/k3d-kubeconfig"
images=(
  aegispulse-gateway:local aegispulse-ingestion:local aegispulse-files:local aegispulse-events:local
  aegispulse-registry:local aegispulse-cases:local aegispulse-risk-scoring:local aegispulse-sensitivity-scanner:local
  aegispulse-doc-extraction:local aegispulse-data-intel:local aegispulse-orchestrator:local aegispulse-console:local
  aegispulse-scheduler-trigger:local aegispulse-migrate:local aegispulse-tools:local
)
py=(uv run -q --no-project --with pyyaml==6.0.4 python)

smoke() {
  local pf_pid status=0
  kubectl -n "$ns" port-forward svc/aegispulse-gateway 18080:8080 >/dev/null 2>&1 & pf_pid=$!
  kubectl -n "$ns" port-forward svc/aegispulse-console 18081:8080 >/dev/null 2>&1 & local pf2=$!
  trap 'kill $pf_pid $pf2 2>/dev/null || true' RETURN
  sleep 3
  for check in "gateway /readyz|http://127.0.0.1:18080/readyz" "gateway JWKS|http://127.0.0.1:18080/.well-known/jwks.json" \
    "console /|http://127.0.0.1:18081/"; do
    code="$(curl -s -o /dev/null -w '%{http_code}' "${check#*|}" || true)"
    echo "smoke: ${check%%|*} → $code"
    [[ "$code" == 200 ]] || status=1
  done
  return $status
}

case "${1:-}" in
  down) k3d cluster delete "$cluster"; rm -f "$KUBECONFIG"; exit 0 ;;
  smoke) smoke; exit $? ;;
  up) ;;
  *) echo "usage: $0 up|smoke|down" >&2; exit 2 ;;
esac

for img in "${images[@]}"; do
  docker image inspect "$img" >/dev/null 2>&1 || { echo "k3d: missing image $img (make images)" >&2; exit 1; }
done
mkdir -p "$(dirname "$KUBECONFIG")"
if ! k3d cluster get "$cluster" >/dev/null 2>&1; then
  k3d cluster create "$cluster" --servers 1 --agents 1 --wait \
    --kubeconfig-update-default=false --kubeconfig-switch-context=false \
    --k3s-arg "--disable=traefik@server:0"
fi
k3d kubeconfig get "$cluster" > "$KUBECONFIG"
chmod 600 "$KUBECONFIG"

# node roles as on the homelab (ADR-0015): stateless → worker label; data stores → dedicated=storage + taint
kubectl label node "k3d-$cluster-server-0" node-role.kubernetes.io/worker=true --overwrite >/dev/null
kubectl label node "k3d-$cluster-agent-0" dedicated=storage --overwrite >/dev/null
kubectl taint node "k3d-$cluster-agent-0" dedicated=storage:NoSchedule --overwrite >/dev/null
k3d image import -c "$cluster" "${images[@]}"

# --- k3d-only broker (the homelab uses the shared platform RabbitMQ, MB-09)
kubectl apply -f "$root/deploy/k8s/k3d-platform/rabbitmq.yaml" -l '!app.kubernetes.io/name' >/dev/null # namespace
"${py[@]}" "$root/scripts/dev/k3d_secrets.py" rabbitmq | kubectl apply -f - >/dev/null
kubectl apply -f "$root/deploy/k8s/k3d-platform/rabbitmq.yaml" >/dev/null
kubectl -n rabbitmq create configmap rabbitmq-init-script --from-file=init.sh="$root/deploy/compose/init/rabbitmq/init.sh" \
  --dry-run=client -o yaml | kubectl apply -f - >/dev/null
kubectl -n rabbitmq create configmap rabbitmq-grants --from-file="$root/packages/contracts/generated/broker" \
  --dry-run=client -o yaml | kubectl apply -f - >/dev/null
kubectl -n rabbitmq rollout status deploy/rabbitmq --timeout=300s
broker_init() { # REQUIRE_TOPIC_PERMISSIONS value
  kubectl -n rabbitmq delete job rabbitmq-init --ignore-not-found >/dev/null
  sed "s/value: \"0\"/value: \"$1\"/" "$root/deploy/k8s/k3d-platform/rabbitmq-init-job.yaml" | kubectl apply -f - >/dev/null
  kubectl -n rabbitmq wait --for=condition=complete job/rabbitmq-init --timeout=300s >/dev/null \
    || { kubectl -n rabbitmq logs job/rabbitmq-init --tail=20 >&2; exit 1; }
  kubectl -n rabbitmq logs job/rabbitmq-init --tail=1
}
broker_init 0

# --- AegisPulse namespace, Secrets, data stores
render="$(mktemp)"; trap 'rm -f "$render"' EXIT
kustomize build "$root/deploy/k8s/overlays/k3d-local" > "$render"
kubectl apply -f "$render" -l '!app.kubernetes.io/component' >/dev/null # namespace, shared ConfigMaps, base policies
"${py[@]}" "$root/scripts/dev/k3d_secrets.py" render "$render" | kubectl apply -f - >/dev/null
# store init scripts: operator-applied with the cluster-admin bootstrap on dev/prod (MB-07)
kustomize build "$root/deploy/k8s/bootstrap/store-init" | kubectl -n "$ns" apply -f - >/dev/null
kubectl apply -f "$render" -l 'app.kubernetes.io/component=datastore' >/dev/null
kubectl apply -f "$render" -l 'app.kubernetes.io/component=networkpolicy' >/dev/null
for s in postgres mongo redis objectstore; do
  kubectl -n "$ns" rollout status "statefulset/aegispulse-$s" --timeout=300s
done

# --- pre-rollout Jobs, in order (§5.3: topology → migrations → Deployments)
run_job() { # name: apply one Job from the render and wait for it
  kubectl -n "$ns" delete job "$1" --ignore-not-found >/dev/null
  kubectl apply -f "$render" -l "app.kubernetes.io/name=$1" >/dev/null
  if ! kubectl -n "$ns" wait --for=condition=complete "job/$1" --timeout=600s >/dev/null; then
    kubectl -n "$ns" logs "job/$1" --tail=30 >&2 || true
    exit 1
  fi
  local ok; ok="$(kubectl -n "$ns" get pods -l "job-name=$1" --field-selector=status.phase=Succeeded -o name | head -1)"
  echo "job $1: $(kubectl -n "$ns" logs "$ok" --tail=1)"
}
kubectl apply -f "$render" -l app.kubernetes.io/name=aegispulse-jobs >/dev/null # the Jobs' shared ServiceAccount
# the migration Job's ServiceAccount only (a label selector would create the Job itself early, before topology)
"${py[@]}" -c '
import sys, yaml
for d in yaml.safe_load_all(open(sys.argv[1])):
    if d and d["kind"] == "ServiceAccount" and d["metadata"]["name"] == "aegispulse-migrate": print("---"); print(yaml.safe_dump(d))' "$render" |
  kubectl apply -f - >/dev/null
run_job aegispulse-mongo-rs-init
run_job aegispulse-topology
broker_init 1 # topic permissions need the exchanges the topology Job declared
run_job aegispulse-migrate-postgres
run_job aegispulse-migrate-mongo
run_job aegispulse-buckets

# --- runtimes, CronJobs, edge objects; then the platform admin (needs registry's schema, not its pods)
kubectl apply -f "$render" -l 'app.kubernetes.io/component notin (migration,datastore)' >/dev/null
run_job aegispulse-registry-bootstrap
fail=0
for d in $(kubectl -n "$ns" get deploy -o name); do
  kubectl -n "$ns" rollout status "$d" --timeout=600s >/dev/null || { echo "k3d: $d not Ready" >&2; fail=1; }
done
kubectl -n "$ns" get pods -o wide
[[ $fail -eq 0 ]] || exit 1
echo "k3d: up (KUBECONFIG=$KUBECONFIG); run '$0 smoke'"
