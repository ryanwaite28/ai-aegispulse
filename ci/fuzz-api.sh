#!/usr/bin/env bash
# PROJECT.md §9.2 verify:dev:fuzz (Phase 17, NFR-08; owner decision 2026-12-16): the Schemathesis fuzz run of the public
# API (tests/security/api-fuzz.spec.ts) against the deployed dev gateway, in a fresh isolated world like the smoke.
# Manual: started with the owner's go-ahead, after the smoke, never at the same time (resource_group dev). Requests are
# held to 15/s: the ingress allows 20 requests/s per client IP and all CI traffic is one IP (ZAP is held to 16).
#   ci/fuzz-api.sh dev
# Env: E2E_PA_EMAIL, E2E_PA_PASSWORD (as ci/smoke.sh, MB-21). Never printed. Exit 2 = not configured.
# After a run, logins of the generated users are throttled for 15 minutes (FR-AUTH-05); a smoke right after may see 429.
set -euo pipefail
cd "$(dirname "$0")/.."
env="${1:-}"
case "$env" in
  dev) base="https://aegispulse-api.rmwhs-dev.space" ;;
  *) echo "usage: $0 dev (active fuzzing never runs against prod, ADR-0014)" >&2; exit 2 ;;
esac
if [[ -z "${E2E_PA_EMAIL:-}" || -z "${E2E_PA_PASSWORD:-}" ]]; then
  echo "fuzz: E2E_PA_EMAIL / E2E_PA_PASSWORD not set for $env (MB-21); fuzz NOT run" >&2
  exit 2
fi
# FUZZ_EDGE: the run goes through Cloudflare, which refuses TRACE itself (tests/security/api-fuzz.spec.ts). Only for
# the public hostname: a run pointed elsewhere (E2E_BASE_URL set) still probes TRACE unless FUZZ_EDGE is set.
edge="${FUZZ_EDGE:-}"; [[ -z "${E2E_BASE_URL:-}" && -z "$edge" ]] && edge=1
export E2E_BASE_URL="${E2E_BASE_URL:-$base}" E2E_PA_EMAIL E2E_PA_PASSWORD FUZZ=1 FUZZ_EDGE="$edge" FUZZ_RATE_LIMIT="${FUZZ_RATE_LIMIT:-15/s}"
[[ "$edge" == 1 ]] && echo "fuzz [$env]: through the Cloudflare edge: TRACE left out of the undeclared-method probes"
code="$(curl -s -o /dev/null -w '%{http_code}' -m 20 -A aegispulse-ci/1.0 "$E2E_BASE_URL/readyz" || true)"
[[ "$code" == 200 ]] || { echo "fuzz: $E2E_BASE_URL/readyz returned $code; gateway not ready" >&2; exit 1; }
echo "fuzz [$env]: Schemathesis against $E2E_BASE_URL at $FUZZ_RATE_LIMIT"
pnpm install --frozen-lockfile --filter @aegispulse/system-tests... >/dev/null
pnpm --filter @aegispulse/system-tests run test:e2e security/api-fuzz.spec.ts
