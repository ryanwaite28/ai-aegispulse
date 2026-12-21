#!/usr/bin/env bash
# make demo-health-probe: local check of the §9.7 webhook health probe through the gateway. The platform admin password is handed
# from the local .env to the demo process's environment and never printed (same handling as make seed).
set -euo pipefail
root="$(cd "$(dirname "$0")/../.." && pwd)"
if [[ -z "${SEED_PA_PASSWORD:-}" ]]; then
  SEED_PA_PASSWORD="$(sed -n 's/^PLATFORM_ADMIN_BOOTSTRAP_PASSWORD=//p' "$root/.env" | tail -n 1)"
fi
export SEED_PA_PASSWORD
pnpm --filter @aegispulse/scheduler-trigger run build >/dev/null
exec node "$root/scripts/demo/health-probe.mts"
