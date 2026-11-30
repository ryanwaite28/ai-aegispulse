#!/usr/bin/env bash
# Phase 9 manifest gate (spec docs/specs/phase-09a-k8s-manifests.md; PROJECT.md §5, NFR-03/05/06/15):
#   1. kustomize build every overlay and bootstrap render → kubeconform -strict (InfisicalSecret CRDs skipped: no schema)
#   2. cross-environment isolation: no prod host/namespace/vhost/bucket in dev renders and the reverse; no ':latest'
#   3. trivy config (HIGH, CRITICAL) on the overlay renders
#   4. ci/check-resource-budget.sh (NFR-03 per node tier)
#   5. secret keys referenced by each runtime ⊆ its Infisical catalog folder (deploy/infisical/secrets-catalog.yaml)
#   6. data-store init copies under deploy/k8s/base/*/files equal their deploy/compose/init originals (one source of truth)
#   7. ci/lint-libredb.sh: LibreDB Studio seed entries (ADR-0021)
# Tools (docs/steering/tech.md): kustomize, kubeconform, trivy, uv. Exit non-zero on the first failing check group.
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
out="$(mktemp -d)"
trap 'rm -rf "$out"' EXIT
renders=(overlays/dev overlays/prod overlays/k3d-local bootstrap/dev bootstrap/prod)

echo "== 1. build + kubeconform"
for r in "${renders[@]}"; do
  f="$out/$(echo "$r" | tr / -).yaml"
  kustomize build "$root/deploy/k8s/$r" > "$f"
  kubeconform -strict -summary -skip InfisicalSecret "$f"
done

echo "== 2. cross-environment isolation"
fail=0
check_absent() { # file, pattern, message
  if grep -nE "$2" "$1" >/dev/null; then echo "FAIL $(basename "$1"): $3"; grep -nE "$2" "$1" | head -3; fail=1; fi
}
for f in "$out"/overlays-dev.yaml "$out"/bootstrap-dev.yaml; do
  check_absent "$f" 'aegispulse(-api|-objects)?\.rmwhs\.com' "prod hostname in a dev render (registry.rmwhs.com is shared)"
  check_absent "$f" 'namespace: aegispulse$' "prod namespace in a dev render"
  check_absent "$f" 'aegispulse-prod' "prod vhost/bucket in a dev render"
done
for f in "$out"/overlays-prod.yaml "$out"/bootstrap-prod.yaml; do
  check_absent "$f" 'aegispulse(-api|-objects)?\.rmwhs-dev\.space' "dev hostname in a prod render"
  check_absent "$f" 'aegispulse-dev' "dev namespace/vhost/bucket in a prod render"
done
for f in "$out"/*.yaml; do check_absent "$f" 'image: [^ ]*:latest' "':latest' image"; done
[[ $fail -eq 0 ]] || exit 1
echo "ok"

echo "== 3. trivy config"
mkdir -p "$out/trivy" && cp "$out"/overlays-*.yaml "$out/trivy/"
trivy config --quiet --severity HIGH,CRITICAL --exit-code 1 "$out/trivy"
echo "ok"

echo "== 4. resource budget"
"$root/ci/check-resource-budget.sh"

echo "== 5. secret references ⊆ catalog folders"
uv run -q --no-project --with pyyaml==6.0.4 python - "$root" "$out/overlays-prod.yaml" <<'PY'
import sys
from pathlib import Path
import yaml
root, render = Path(sys.argv[1]), sys.argv[2]
folders = yaml.safe_load((root / "deploy/infisical/secrets-catalog.yaml").read_text())["folders"]
bad = []
for doc in yaml.safe_load_all(open(render)):
    if not doc:
        continue
    spec = doc.get("spec", {})
    pod = (spec.get("template") or spec.get("jobTemplate", {}).get("spec", {}).get("template") or {}).get("spec", {})
    for ctr in pod.get("containers", []) + pod.get("initContainers", []):
        for src in ctr.get("envFrom", []) or []:
            name = (src.get("secretRef") or {}).get("name")
            if name and name.removeprefix("aegispulse-").removesuffix("-secrets") not in folders:
                bad.append(f"{doc['kind']}/{doc['metadata']['name']}: envFrom {name} is not a catalog folder")
        for e in ctr.get("env", []) or []:
            ref = (e.get("valueFrom") or {}).get("secretKeyRef")
            if not ref:
                continue
            folder = ref["name"].removeprefix("aegispulse-").removesuffix("-secrets")
            if ref["key"] not in (folders.get(folder) or {}):
                bad.append(f"{doc['kind']}/{doc['metadata']['name']}: {ref['name']}.{ref['key']} not in catalog folder {folder}")
for b in bad:
    print("FAIL", b)
sys.exit(1 if bad else 0)
PY
echo "ok"

echo "== 6. k8s init copies = compose originals"
copies=(
  "common/files/render.sh:render.sh"
  "postgres/files/01-roles-schemas.sh:postgres/01-roles-schemas.sh"
  "mongo/files/01-users.js:mongo/01-users.js"
  "redis/files/redis.conf.tmpl:redis/redis.conf.tmpl"
  "objectstore/files/s3.json.tmpl:objectstore/s3.json.tmpl"
)
for pair in "${copies[@]}"; do
  k8s="$root/deploy/k8s/base/${pair%%:*}"; compose="$root/deploy/compose/init/${pair#*:}"
  if ! cmp -s "$k8s" "$compose"; then echo "FAIL ${pair%%:*} differs from deploy/compose/init/${pair#*:} (copy it over)"; fail=1; fi
done
[[ $fail -eq 0 ]] || exit 1
echo "ok"

echo "== 7. LibreDB Studio seed entries"
"$root/ci/lint-libredb.sh"
echo "lint-k8s: all checks passed"
