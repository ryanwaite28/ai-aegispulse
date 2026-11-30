#!/usr/bin/env bash
# k3d parity cluster for deploy/k8s/overlays/k3d-local (spec docs/specs/phase-09a-k8s-manifests.md).
#   scripts/dev/k3d.sh up     create the cluster (1 server = compute/worker, 1 agent = tainted storage node, like
#                             ADR-0015), import local images, apply Secrets from .env, data stores, then the Jobs in order
#   scripts/dev/k3d.sh down   delete the cluster
# Never touches ~/.kube/config: the kubeconfig lives in ~/.cache/aegispulse/k3d-kubeconfig.
set -euo pipefail
root="$(cd "$(dirname "$0")/../.." && pwd)"
cluster=aegispulse-local
ns=aegispulse-local
export KUBECONFIG="${XDG_CACHE_HOME:-$HOME/.cache}/aegispulse/k3d-kubeconfig"
images=(aegispulse-events:local aegispulse-tools:local aegispulse-migrate:local)

case "${1:-}" in
  down) k3d cluster delete "$cluster"; rm -f "$KUBECONFIG"; exit 0 ;;
  up) ;;
  *) echo "usage: $0 up|down" >&2; exit 2 ;;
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

render="$(mktemp)"; trap 'rm -f "$render"' EXIT
kustomize build "$root/deploy/k8s/overlays/k3d-local" > "$render"
kubectl apply -f "$render" -l '!app.kubernetes.io/component' >/dev/null # namespace (unlabelled component)
uv run -q --no-project --with pyyaml==6.0.4 python "$root/scripts/dev/k3d_secrets.py" postgres mongo redis objectstore \
  | kubectl apply -f - >/dev/null
kubectl apply -f "$render" -l 'app.kubernetes.io/component!=migration'
for s in postgres mongo redis objectstore; do
  kubectl -n "$ns" rollout status "statefulset/aegispulse-$s" --timeout=300s
done

run_job() { # name: apply one Job from the render and wait for it
  kubectl -n "$ns" delete job "$1" --ignore-not-found >/dev/null
  kubectl apply -f "$render" -l "app.kubernetes.io/name=$1" >/dev/null
  if ! kubectl -n "$ns" wait --for=condition=complete "job/$1" --timeout=300s; then
    kubectl -n "$ns" logs "job/$1" --tail=30 >&2 || true
    exit 1
  fi
  kubectl -n "$ns" logs "job/$1" --tail=12
}
kubectl apply -f "$render" -l app.kubernetes.io/name=aegispulse-jobs >/dev/null # the Jobs' shared ServiceAccount
run_job aegispulse-mongo-rs-init
run_job aegispulse-migrate-postgres
run_job aegispulse-migrate-mongo
run_job aegispulse-buckets
kubectl -n "$ns" get pods -o wide
echo "k3d: up (KUBECONFIG=$KUBECONFIG)"
