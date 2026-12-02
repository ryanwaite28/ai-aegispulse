#!/usr/bin/env bash
# Self-tests for the CI guardrail scripts. Each case asserts an exit code against a fixture.
set -uo pipefail
here="$(cd "$(dirname "$0")" && pwd)"; ci="$(cd "$here/.." && pwd)"
pass=0; fail=0
expect() { # expect <name> <expected-exit> <cmd...>
  local name="$1" want="$2"; shift 2
  local out; out="$("$@" 2>&1)"; local rc=$?
  if [[ "$rc" == "$want" ]]; then pass=$((pass+1)); echo "ok   - $name"; else fail=$((fail+1)); echo "FAIL - $name (exit $rc, want $want)"; printf '       %s\n' "${out//$'\n'/$'\n'       }"; fi
}
tmp="$(mktemp -d)"; trap 'rm -rf "$tmp"' EXIT

# --- check-boundaries ---
mkdir -p "$tmp/clean/gateway/nest-http/src/clients" "$tmp/clean/services/files/src/service"
echo "import { request } from 'undici';" > "$tmp/clean/gateway/nest-http/src/clients/files.client.ts"
echo "import type { FileRow } from '../db/files.repository.js';" > "$tmp/clean/services/files/src/service/files.service.ts"
expect "boundaries: clean tree passes" 0 "$ci/check-boundaries.sh" "$tmp/clean"

mkdir -p "$tmp/bad1/gateway/nest-http/src"; echo "import { Pool } from 'pg';" > "$tmp/bad1/gateway/nest-http/src/x.ts"
expect "boundaries: gateway importing pg fails" 1 "$ci/check-boundaries.sh" "$tmp/bad1"
mkdir -p "$tmp/bad2/workers/scheduler-trigger/src"; echo "import Redis from 'ioredis';" > "$tmp/bad2/workers/scheduler-trigger/src/y.ts"
expect "boundaries: worker importing ioredis fails" 1 "$ci/check-boundaries.sh" "$tmp/bad2"
mkdir -p "$tmp/bad3/gateway/nest-http/src/modules/cases"; touch "$tmp/bad3/gateway/nest-http/src/modules/cases/cases.service.ts"
expect "boundaries: *.service.ts in gateway fails" 1 "$ci/check-boundaries.sh" "$tmp/bad3"
mkdir -p "$tmp/bad4/services/cases-ts/src/domain"; echo "import Fastify from 'fastify';" > "$tmp/bad4/services/cases-ts/src/domain/policy.ts"
expect "boundaries: fastify import in domain fails" 1 "$ci/check-boundaries.sh" "$tmp/bad4"
mkdir -p "$tmp/bad5/services/risk-scoring/src/aegis_risk/service"; echo "from fastapi import APIRouter" > "$tmp/bad5/services/risk-scoring/src/aegis_risk/service/score.py"
expect "boundaries: fastapi import in python service layer fails" 1 "$ci/check-boundaries.sh" "$tmp/bad5"

# --- check-migrations (throwaway repo) ---
repo="$tmp/repo"; mkdir -p "$repo/services/files/db/migrations"; cp "$ci/check-migrations.sh" "$tmp/check-migrations.sh"
(
  cd "$repo" && git init -q -b main && git config user.email t@t && git config user.name t
  echo "CREATE TABLE a();" > services/files/db/migrations/V1__a.sql && git add . && git commit -qm base
  git checkout -qb feature
)
(cd "$repo" && echo "CREATE TABLE b();" > services/files/db/migrations/V2__b.sql && git add . && git commit -qm add)
expect "migrations: adding a new file passes" 0 bash -c "cd '$repo' && '$tmp/check-migrations.sh' main"
(cd "$repo" && echo "-- edited" >> services/files/db/migrations/V1__a.sql && git commit -qam edit)
expect "migrations: editing committed file fails" 1 bash -c "cd '$repo' && '$tmp/check-migrations.sh' main"

# --- resource budget ---
expect "budget: compliant manifests pass" 0 "$ci/check-resource-budget.sh" "$here/fixtures/prod"
expect "budget: missing limits / over budget fail" 1 "$ci/check-resource-budget.sh" "$here/fixtures/dev"

# --- layer sizes (NFR-15): needs a local Docker daemon; FROM scratch images, nothing is pulled ---
if docker info >/dev/null 2>&1 && command -v jq >/dev/null; then
  small="$tmp/small"; big="$tmp/big"; mkdir -p "$small" "$big"
  head -c 1024 /dev/urandom > "$small/blob"
  head -c 96000000 /dev/urandom > "$big/blob"   # random data does not compress: one ~96 MB pushed layer
  printf 'FROM scratch\nCOPY blob /blob\n' > "$small/Dockerfile"; cp "$small/Dockerfile" "$big/Dockerfile"
  docker build -q -t aegis-ci-selftest:small "$small" >/dev/null && docker build -q -t aegis-ci-selftest:big "$big" >/dev/null
  expect "layer sizes: small layer passes" 0 "$ci/check-layer-sizes.sh" aegis-ci-selftest:small
  expect "layer sizes: 96 MB incompressible layer fails" 1 "$ci/check-layer-sizes.sh" aegis-ci-selftest:big
  docker image rm -f aegis-ci-selftest:small aegis-ci-selftest:big >/dev/null 2>&1 || true
else
  echo "skip - layer sizes (no Docker daemon or jq)"
fi

# --- tests/security/netpol.sh (stub kubectl: no cluster; the probe's results come from $NETPOL_LOGS) ---
np="$tmp/netpol"; mkdir -p "$np/bin"
cat > "$np/bin/kubectl" <<'STUB'
#!/usr/bin/env bash
for a in "$@"; do case "$a" in
  deployment) echo "${NETPOL_IMAGE:-registry.example/aegispulse/gateway@sha256:$(printf 'a%.0s' {1..64})}"; exit 0 ;;
  svc) [[ " $* " == *" aegispulse-dev "* ]] && printf 'aegispulse-postgres 5432 \naegispulse-gateway 8080 \n'; exit 0 ;;
  apply) cat >/dev/null; exit 0 ;;
  delete|wait) exit 0 ;;
  logs) cat "$NETPOL_LOGS"; exit 0 ;;
esac; done
STUB
chmod +x "$np/bin/kubectl"
probe_ok='PROBE control/kube-dns:53 connected
PROBE aegispulse-dev/aegispulse-postgres:5432 timeout
PROBE aegispulse-dev/aegispulse-gateway:8080 ECONNREFUSED
PROBE aegispulse/aegispulse-postgres nxdomain
PROBE aegispulse/aegispulse-mongo nxdomain
PROBE aegispulse/aegispulse-redis nxdomain
PROBE aegispulse/aegispulse-objectstore nxdomain
PROBE aegispulse/aegispulse-gateway nxdomain
PROBE aegispulse/aegispulse-registry nxdomain
PROBE aegispulse/aegispulse-cases nxdomain
PROBE internet/1.1.1.1:443 timeout
PROBE platform/rabbitmq:5672 connected'
printf '%s\n' "$probe_ok" > "$np/ok"
sed 's|aegispulse-dev/aegispulse-postgres:5432 timeout|aegispulse-dev/aegispulse-postgres:5432 connected|' "$np/ok" > "$np/leak"
sed 's|internet/1.1.1.1:443 timeout|internet/1.1.1.1:443 connected|' "$np/ok" > "$np/egress"
sed 's|control/kube-dns:53 connected|control/kube-dns:53 timeout|' "$np/ok" > "$np/nocontrol"
grep -v 'gateway:8080' "$np/ok" > "$np/missing"
netpol() { PATH="$np/bin:$PATH" NETPOL_LOGS="$np/$1" "$ci/../tests/security/netpol.sh" dev; }
expect "netpol: all forbidden connections refused passes" 0 netpol ok
expect "netpol: a reachable data store fails" 1 netpol leak
expect "netpol: open internet egress fails" 1 netpol egress
expect "netpol: positive control down is inconclusive, not a pass" 1 netpol nocontrol
expect "netpol: a target without a probe result fails" 1 netpol missing
expect "netpol: unpinned probe image fails" 1 env NETPOL_IMAGE=registry.example/gateway:1 PATH="$np/bin:$PATH" NETPOL_LOGS="$np/ok" "$ci/../tests/security/netpol.sh" dev
expect "netpol: usage" 2 "$ci/../tests/security/netpol.sh" staging

echo; echo "ci self-tests: $pass passed, $fail failed"
[[ $fail -eq 0 ]]
