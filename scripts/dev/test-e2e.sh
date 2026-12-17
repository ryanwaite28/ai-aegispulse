#!/usr/bin/env bash
# E2E + security suites against the running compose stack (PROJECT.md §14). The harness logs in as the bootstrap
# PLATFORM_ADMIN (FR-TEN-09): its password is handed to the test process from the local .env and never printed.
# In CI the same variable comes from a masked CI variable instead. Requires `make up` (+ registry-bootstrap once).
set -euo pipefail
root="$(cd "$(dirname "$0")/../.." && pwd)"
if [[ -z "${E2E_PA_PASSWORD:-}" ]]; then
  [[ -f "$root/.env" ]] || { echo "test-e2e: .env missing; run make env" >&2; exit 2; }
  E2E_PA_PASSWORD="$(sed -n 's/^PLATFORM_ADMIN_BOOTSTRAP_PASSWORD=//p' "$root/.env" | tail -n 1)"
  [[ -n "$E2E_PA_PASSWORD" ]] || { echo "test-e2e: PLATFORM_ADMIN_BOOTSTRAP_PASSWORD missing; run scripts/dev/ensure-local-vars.sh" >&2; exit 2; }
fi
export E2E_PA_PASSWORD
# NFR-07 log redaction (tests/security/log-redaction.spec.ts) also searches the local OpenObserve trace stream.
if [[ -z "${OPENOBSERVE_LOCAL_PASSWORD:-}" && -f "$root/.env" ]]; then
  OPENOBSERVE_LOCAL_PASSWORD="$(sed -n 's/^OPENOBSERVE_LOCAL_PASSWORD=//p' "$root/.env" | tail -n 1)"
fi
export OPENOBSERVE_LOCAL_PASSWORD="${OPENOBSERVE_LOCAL_PASSWORD:-}"
# Optional arguments are vitest filters, e.g. `scripts/dev/test-e2e.sh e2e/correlation.e2e.test.ts` runs one file.
cd "$root" && pnpm --filter @aegispulse/system-tests run test:e2e "$@"
