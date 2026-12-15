#!/usr/bin/env bash
# Record what dev does while one pipeline job runs, so a failure can be explained from measurements instead of from
# a guess (.claude/skills/ci-triage). Read-only: kubectl get/top/logs and port-forwards to /livez and /healthz.
#   scripts/ciops/capture-dev.sh <job-name> <out-dir> [max-seconds]      e.g. verify:dev:smoke /tmp/cap 900
# Waits until <job-name> of the pipeline of CAPTURE_REV (default HEAD) is running, then writes into <out-dir> until the job ends:
#   placement.txt   pod, status, restarts, node (once, at the start)
#   health.log      every second: /livez status and latency per service in CAPTURE_SERVICES (default below),
#                   plus the /healthz body of the first one (which dependency check is slow)
#   top.log         every 10 s: node CPU and the five busiest pods
#   ingress.log     ingress access lines matching CAPTURE_INGRESS (default: 5xx answers), client addresses masked
# Needs KUBECONFIG and the GitLab variables of scripts/ciops/pipeline.py. Works with the macOS bash 3.2.
set -uo pipefail
job="${1:-}"; out="${2:-}"; max="${3:-1200}"
[[ -n "$job" && -n "$out" ]] || { echo "usage: $0 <job-name> <out-dir> [max-seconds]" >&2; exit 2; }
: "${KUBECONFIG:?set KUBECONFIG explicitly}"
ns="${CAPTURE_NAMESPACE:-aegispulse-dev}"
services="${CAPTURE_SERVICES:-gateway:8080 ingestion:8081 files:8082 registry:8084}"
ingress_grep="${CAPTURE_INGRESS:-\" 5[0-9][0-9] [0-9]+ \"}"
here="$(cd "$(dirname "$0")" && pwd)"
mkdir -p "$out"
state() { python3 "$here/pipeline.py" jobs "${CAPTURE_REV:-HEAD}" 2>/dev/null | awk -v j="$job" '$2 == j { print $3 }' | head -1; }

for _ in $(seq 1 480); do
  s="$(state)"
  case "$s" in running) break ;; success | failed | canceled | skipped) echo "capture: $job already $s"; exit 0 ;; esac
  sleep 20
done
[[ "$(state)" == running ]] || { echo "capture: $job did not start" >&2; exit 1; }
echo "capture: $job running at $(date -u +%H:%M:%S)"

kubectl get pods -n "$ns" -o wide --no-headers | grep -vE 'Completed|Error' | awk '{print $1,$3,$4,$7}' > "$out/placement.txt"
pids=""
ing="$(kubectl get pods -n ingress-nginx -l app.kubernetes.io/component=controller -o jsonpath='{.items[0].metadata.name}')"
kubectl logs -f -n ingress-nginx "$ing" --since=5s 2>/dev/null | grep --line-buffered -E "$ingress_grep" \
  | sed -l -E 's/^[^ ]+/IP/; s/([0-9]{1,3}\.){3}[0-9]{1,3}/IP/g' > "$out/ingress.log" &
pids="$pids $!"
port=18100; map=""
for item in $services; do
  port=$((port + 1))
  kubectl port-forward -n "$ns" "deploy/aegispulse-${item%%:*}" "$port:${item##*:}" > /dev/null 2>&1 &
  pids="$pids $!"; map="$map ${item%%:*}:$port"
done
# shellcheck disable=SC2086 # the pid list is split on purpose
trap 'kill $pids 2>/dev/null; pkill -f "logs -f -n ingress-nginx $ing" 2>/dev/null' EXIT
sleep 3
: > "$out/health.log"; : > "$out/top.log"
first="${map# }"; first="${first%% *}"
for i in $(seq 1 "$max"); do
  line="$(date -u +%H:%M:%S)"
  for item in $map; do
    line="$line ${item%%:*}=$(curl -s -m 10 -o /dev/null -w '%{http_code}/%{time_total}' "http://127.0.0.1:${item##*:}/livez")"
  done
  echo "$line healthz[${first%%:*}]=$(curl -s -m 10 "http://127.0.0.1:${first##*:}/healthz" | tr -d '\n' | cut -c1-500)" >> "$out/health.log"
  if [[ $((i % 10)) -eq 0 ]]; then
    echo "$(date -u +%H:%M:%S) $(kubectl top node --no-headers 2>/dev/null | awk '{printf "%s=%s ", $1, $3}')| $(kubectl top pod -n "$ns" --no-headers 2>/dev/null | sort -k2 -n -r | head -5 | awk '{printf "%s=%s ", $1, $2}')" >> "$out/top.log"
    [[ $((i % 30)) -eq 0 && "$(state)" != running ]] && break
  fi
  sleep 1
done
echo "capture: done at $(date -u +%H:%M:%S), $job $(state); files in $out"
