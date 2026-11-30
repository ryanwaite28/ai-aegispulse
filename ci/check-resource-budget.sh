#!/usr/bin/env bash
# NFR-03 / NFR-15: every container declares requests+limits, and namespace request totals stay within budget.
# Usage: ci/check-resource-budget.sh [overlay-dir...]   (default: deploy/k8s/overlays/{dev,prod} if present)
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
overlays=("$@")
if [[ ${#overlays[@]} -eq 0 ]]; then
  for env in dev prod; do [[ -d "$root/deploy/k8s/overlays/$env" ]] && overlays+=("$root/deploy/k8s/overlays/$env"); done
fi
if [[ ${#overlays[@]} -eq 0 ]]; then echo "check-resource-budget: no overlays yet (Phase 9); skipping"; exit 0; fi
fail=0
for overlay in "${overlays[@]}"; do
  env="$(basename "$overlay")"
  if [[ -f "$overlay/kustomization.yaml" ]]; then
    # the pinned standalone kustomize (same renderer as ci/lint-k8s.sh); kubectl's embedded copy only as a fallback
    if command -v kustomize >/dev/null; then rendered="$(kustomize build "$overlay")"
    elif command -v kubectl >/dev/null; then rendered="$(kubectl kustomize "$overlay")"
    else echo "check-resource-budget: kustomize not found (ci/install-k8s-tools.sh or make bootstrap)" >&2; exit 2; fi
  else rendered="$(cat "$overlay"/*.yaml)"; fi
  printf '%s' "$rendered" | uv run -q --no-project --with pyyaml==6.0.4 python "$root/ci/lib/resource_budget.py" --env "$env" || fail=1
done
exit $fail
