#!/usr/bin/env bash
# Phase 9 / PROJECT.md §9.5, §9.2 (env:sleep:dev), ADR-0014: put a non-prod AegisPulse namespace to sleep or wake it.
#   ci/lib/env-power.sh sleep|wake dev|local        (wrapped by ci/env-sleep.sh, ci/env-wake.sh, make env-sleep/env-wake)
# sleep: suspend CronJobs, then scale Deployments, then StatefulSets (clients before stores) to 0, recording each
#        workload's replicas in the annotation aegispulse.io/awake-replicas. Data (PVCs) is kept.
# wake:  restore StatefulSets first and wait until they are ready, then Deployments, then resume the CronJobs sleep
#        suspended. Both are idempotent. Only namespace-scoped patches, so the CI deployer Role is enough (no */scale).
# prod is refused by name and by the namespace label aegispulse.io/env=prod; uses the current kubectl context/KUBECONFIG.
set -euo pipefail
mode="${1:-}"; env="${2:-}"
case "$env" in
  dev) ns=aegispulse-dev ;;
  local) ns=aegispulse-local ;; # k3d parity cluster
  prod) echo "refused: env-$mode never targets prod (ADR-0014)" >&2; exit 1 ;;
  *) echo "usage: $0 sleep|wake dev|local" >&2; exit 2 ;;
esac
[[ "$mode" == sleep || "$mode" == wake ]] || { echo "usage: $0 sleep|wake dev|local" >&2; exit 2; }
label="$(kubectl get namespace "$ns" -o jsonpath='{.metadata.labels.aegispulse\.io/env}')"
[[ "$label" != prod ]] || { echo "refused: namespace $ns is labelled aegispulse.io/env=prod" >&2; exit 1; }
k() { kubectl -n "$ns" "$@"; }
ann=aegispulse.io/awake-replicas
cj_ann=aegispulse.io/suspended-by

rows() { # kind → "name replicas annotation" per object
  k get "$1" -o jsonpath="{range .items[*]}{.metadata.name}{\" \"}{.spec.replicas}{\" \"}{.metadata.annotations.aegispulse\.io/awake-replicas}{\"\n\"}{end}"
}

if [[ "$mode" == sleep ]]; then
  k get cronjob -o jsonpath='{range .items[*]}{.metadata.name}{" "}{.spec.suspend}{"\n"}{end}' | while read -r name suspended; do
    [[ -n "$name" && "$suspended" != true ]] || continue
    k patch cronjob "$name" --type merge -p "{\"metadata\":{\"annotations\":{\"$cj_ann\":\"env-sleep\"}},\"spec\":{\"suspend\":true}}" >/dev/null
    echo "cronjob/$name suspended"
  done
  for kind in deployment statefulset; do
    rows "$kind" | while read -r name replicas _; do
      [[ -n "$name" && "${replicas:-0}" -gt 0 ]] || continue
      k patch "$kind" "$name" --type merge \
        -p "{\"metadata\":{\"annotations\":{\"$ann\":\"$replicas\"}},\"spec\":{\"replicas\":0}}" >/dev/null
      echo "$kind/$name $replicas -> 0"
    done
  done
  echo "env-sleep [$env]: $ns asleep (PVCs kept; wake with: make env-wake ENV=$env)"
else
  for kind in statefulset deployment; do
    rows "$kind" | while read -r name replicas awake; do
      [[ -n "$name" && "${replicas:-0}" -eq 0 && -n "$awake" ]] || continue
      k patch "$kind" "$name" --type merge -p "{\"metadata\":{\"annotations\":{\"$ann\":null}},\"spec\":{\"replicas\":$awake}}" >/dev/null
      echo "$kind/$name 0 -> $awake"
    done
    if [[ "$kind" == statefulset ]]; then # stores first: clients start against ready stores
      for sts in $(k get statefulset -o jsonpath='{.items[*].metadata.name}'); do
        k rollout status "statefulset/$sts" --timeout="${WAKE_TIMEOUT:-300s}" >/dev/null
      done
    fi
  done
  k get cronjob -o jsonpath="{range .items[*]}{.metadata.name}{\" \"}{.metadata.annotations.aegispulse\.io/suspended-by}{\"\n\"}{end}" |
    while read -r name by; do
      [[ -n "$name" && "$by" == env-sleep ]] || continue
      k patch cronjob "$name" --type merge -p "{\"metadata\":{\"annotations\":{\"$cj_ann\":null}},\"spec\":{\"suspend\":false}}" >/dev/null
      echo "cronjob/$name resumed"
    done
  echo "env-wake [$env]: $ns awake"
fi
