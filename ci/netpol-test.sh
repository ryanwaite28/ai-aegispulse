#!/usr/bin/env bash
# PROJECT.md §9.2 verify:{dev,prod}:netpol: runs tests/security/netpol.sh as the namespace-scoped CI deployer (MB-07/MB-12).
#   ci/netpol-test.sh dev|prod
set -euo pipefail
cd "$(dirname "$0")/.."
env="${1:-}"
[[ "$env" == dev || "$env" == prod ]] || { echo "usage: $0 dev|prod" >&2; exit 2; }
work="$(mktemp -d)"; trap 'rm -rf "$work"' EXIT; chmod 700 "$work"
# shellcheck source=ci/lib/kube-login.sh
. ci/lib/kube-login.sh
kube_login "$env"
tests/security/netpol.sh "$env" # not exec: the EXIT trap must remove the kubeconfig
mkdir -p "ci-out/verified/$env" && echo "${CI_COMMIT_SHA:-local} ${CI_JOB_ID:-0}" > "ci-out/verified/$env/netpol" # ADR-0026
