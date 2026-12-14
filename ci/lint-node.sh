#!/usr/bin/env bash
# ESLint + Prettier + workspace typecheck (NFR-14).
set -euo pipefail
cd "$(dirname "$0")/.."
pnpm install --frozen-lockfile --prefer-offline
pnpm run lint
pnpm run typecheck
# §11 Phase 17 controller lint rule (check-boundaries rule 4), enforced here where Node and typescript are installed.
node ci/lib/gateway-controller-calls.mts .
echo "lint-node: OK"
