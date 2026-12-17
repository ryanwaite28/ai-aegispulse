#!/usr/bin/env bash
# make chaos SCENARIO=<name> (PROJECT.md §11 Phase 18, NFR-02/NFR-10; spec docs/specs/NFR-02-10-chaos.md): runs one
# scenario of tests/chaos/ (fault injection + its zero-loss / zero-duplicate assertions) against the LOCAL compose
# stack. Faults are injected with docker compose; a non-loopback target is refused (prod is never chaos-tested,
# ADR-0014; dev runs need the owner's go-ahead each time). The platform admin password goes from .env to the test
# process and is never printed.
#   scripts/demo/chaos/run.sh <scenario>      scenarios: ls tests/chaos/*.chaos.test.ts
set -euo pipefail
root="$(cd "$(dirname "$0")/../../.." && pwd)"
scenario="${1:-}"
file="$root/tests/chaos/${scenario}.chaos.test.ts"
if [[ -z "$scenario" || ! -f "$file" ]]; then
  echo "usage: make chaos SCENARIO=<name>; scenarios:" >&2
  for f in "$root"/tests/chaos/*.chaos.test.ts; do b="$(basename "$f")"; echo "  ${b%.chaos.test.ts}" >&2; done
  exit 2
fi
case "${E2E_BASE_URL:-http://127.0.0.1:8080}" in
  http://127.0.0.1:*|http://localhost:*) ;;
  *) echo "chaos: refusing a non-local target (${E2E_BASE_URL}); scenarios run against the compose stack only" >&2; exit 2 ;;
esac
if [[ -z "${E2E_PA_PASSWORD:-}" ]]; then
  [[ -f "$root/.env" ]] || { echo "chaos: .env missing; run make env" >&2; exit 2; }
  E2E_PA_PASSWORD="$(sed -n 's/^PLATFORM_ADMIN_BOOTSTRAP_PASSWORD=//p' "$root/.env" | tail -n 1)"
fi
export E2E_PA_PASSWORD
cd "$root"
# An interrupted scenario must not leave the stack changed: mongo-restart stops MongoDB, scanner-latency puts toxiproxy
# between events and the scanner (deploy/compose/chaos.yml).
compose=(docker compose --env-file .env -f deploy/compose/docker-compose.yml)
restore() {
  case "$scenario" in
    mongo-restart) "${compose[@]}" start mongo >/dev/null 2>&1 || echo "chaos: MongoDB did not start again" >&2 ;;
    scanner-latency)
      "${compose[@]}" up -d --no-deps --no-build events >/dev/null 2>&1 || echo "chaos: events was not restored" >&2
      "${compose[@]}" -f deploy/compose/chaos.yml rm -sf toxiproxy >/dev/null 2>&1 || echo "chaos: toxiproxy is still there" >&2
      ;;
  esac
}
trap restore EXIT
# A sleeping Mac pauses the Docker VM mid-scenario and falsifies its timeline.
if command -v caffeinate >/dev/null; then caffeinate -i -w $$ & fi
pnpm --filter @aegispulse/system-tests run test:chaos "chaos/${scenario}.chaos.test.ts" --reporter=verbose
