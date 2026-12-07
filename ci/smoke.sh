#!/usr/bin/env bash
# PROJECT.md §9.2 verify:dev:smoke (Phase 10): the E2E + security suites (tests/e2e, tests/security) against the deployed
# environment's public gateway, exactly like a real client. Each run builds an isolated world (fresh tenants, users and
# an INTEGRATION account), so it is safe on dev, whose data is resettable (ADR-0014).
#   ci/smoke.sh dev
# Env: E2E_PA_EMAIL, E2E_PA_PASSWORD (the dev platform admin, FR-TEN-09; GitLab variables scoped to environment dev,
# protected + masked, MB-21). Never printed. Exit 2 = not configured yet (the CI job allows that exit code, visibly).
# prod: the read-mostly subset arrives with prod promotion (§9.2 verify:prod:smoke); refused here.
set -euo pipefail
cd "$(dirname "$0")/.."
env="${1:-}"
case "$env" in
  dev) base="https://aegispulse-api.rmwhs-dev.space" ;;
  prod) echo "smoke: the prod read-mostly subset arrives with prod promotion; refusing the full suite on prod" >&2; exit 1 ;;
  *) echo "usage: $0 dev" >&2; exit 2 ;;
esac
if [[ -z "${E2E_PA_EMAIL:-}" || -z "${E2E_PA_PASSWORD:-}" ]]; then
  echo "smoke: E2E_PA_EMAIL / E2E_PA_PASSWORD not set for $env (MB-21); smoke NOT run" >&2
  exit 2
fi
export E2E_BASE_URL="${E2E_BASE_URL:-$base}" E2E_PA_EMAIL E2E_PA_PASSWORD
code="$(curl -s -o /dev/null -w '%{http_code}' -m 20 -A aegispulse-ci/1.0 "$E2E_BASE_URL/readyz" || true)"
[[ "$code" == 200 ]] || { echo "smoke: $E2E_BASE_URL/readyz returned $code; gateway not ready" >&2; exit 1; }
echo "smoke [$env]: E2E + security suites against $E2E_BASE_URL"
pnpm install --frozen-lockfile --filter @aegispulse/system-tests... >/dev/null
pnpm --filter @aegispulse/system-tests run test:e2e
mkdir -p "ci-out/verified/$env" && echo "${CI_COMMIT_SHA:-local} ${CI_JOB_ID:-0}" > "ci-out/verified/$env/smoke" # ADR-0026
