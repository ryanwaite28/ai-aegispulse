#!/usr/bin/env bash
# MB-33 (ADR-0029, PROJECT.md §9.7): install the cluster platform alerting services, ntfy and Uptime Kuma, from
# deploy/k8s/platform/. Operator-run with a kubeconfig that may create namespaces; idempotent (kubectl apply).
#
#   deploy/bootstrap/40-alerting-platform.sh check     # render + server-side dry run, changes nothing
#   deploy/bootstrap/40-alerting-platform.sh apply     # apply, then wait for both rollouts
#
# Nothing here holds a secret: ntfy users and tokens (MB-28) and the Uptime Kuma admin account are created after the
# install, by the owner. Complete the Uptime Kuma first-run setup through a port-forward BEFORE adding its Cloudflare
# Tunnel route: until an admin exists, whoever opens the page first creates one.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
platform="$here/../k8s/platform"
kc=(kubectl --kubeconfig "${KUBECONFIG:-$HOME/.kube/config}")
components=(ntfy uptime-kuma)
mode="${1:-}"
case "$mode" in
  check)
    for c in "${components[@]}"; do
      echo "== $c: render"; "${kc[@]}" kustomize "$platform/$c" > /dev/null
      # The namespace does not exist before the first apply, so the dry run checks the Namespace object alone first.
      if "${kc[@]}" get namespace "$c" > /dev/null 2>&1; then
        echo "== $c: server-side dry run"; "${kc[@]}" apply --dry-run=server -k "$platform/$c"
      else
        echo "== $c: namespace absent; client-side dry run (server check after the first apply)"
        "${kc[@]}" apply --dry-run=client -k "$platform/$c"
      fi
    done ;;
  apply)
    for c in "${components[@]}"; do
      echo "== $c: apply"; "${kc[@]}" apply -k "$platform/$c"
    done
    for c in "${components[@]}"; do
      "${kc[@]}" -n "$c" rollout status "deployment/$c" --timeout=180s
    done
    "${kc[@]}" -n ntfy exec deploy/ntfy -- wget -q -O - http://127.0.0.1:8080/v1/health; echo ;;
  *) echo "usage: $0 check|apply" >&2; exit 2 ;;
esac
