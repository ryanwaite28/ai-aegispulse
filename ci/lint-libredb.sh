#!/usr/bin/env bash
# ADR-0021 gate for deploy/libredb: the AegisPulse seed entries are admin-only, managed, read-only, prefixed, and carry
# credentials only as whole ${AEGISPULSE_<ENV>_*} references of their own environment; the merge logic keeps other
# projects' entries (offline self-test against a fixture). Called by ci/lint-k8s.sh.
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
py=(uv run -q --no-project --with pyyaml==6.0.4 python "$root/deploy/libredb/seed_merge.py")
"${py[@]}" lint
"${py[@]}" selftest >/dev/null || { "${py[@]}" selftest; exit 1; }
echo "lint-libredb: ok"
