#!/usr/bin/env bash
# PROJECT.md §9.2 scan:trivy / §3 supply chain (Phase 10): for every image digest this pipeline deploys
# (ci-out/digests, from plan:images and build:images):
#   - Trivy image scan: fails on CRITICAL/HIGH vulnerabilities that have a fix (--ignore-unfixed). Accepted exceptions
#     live in .trivyignore with an expiry date and a ticket (ci/check-exceptions.sh).
#   - Syft CycloneDX SBOM per image -> ci-out/sbom/<image>.cdx.json (pipeline artifact; cosign attestation follows MB-13).
# Reports: ci-out/scan/<image>.trivy.json and a per-image summary line. Registry auth: CI_REGISTRY_USER/PASSWORD (job
# token), passed to both tools through their documented environment variables, never on the command line.
set -euo pipefail
cd "$(dirname "$0")/.."
: "${CI_REGISTRY:?}" "${CI_REGISTRY_USER:?}" "${CI_REGISTRY_PASSWORD:?}" "${CI_REGISTRY_IMAGE:?}"
export TRIVY_USERNAME="$CI_REGISTRY_USER" TRIVY_PASSWORD="$CI_REGISTRY_PASSWORD"
export SYFT_REGISTRY_AUTH_AUTHORITY="$CI_REGISTRY" SYFT_REGISTRY_AUTH_USERNAME="$CI_REGISTRY_USER" \
  SYFT_REGISTRY_AUTH_PASSWORD="$CI_REGISTRY_PASSWORD"
export TRIVY_CACHE_DIR="${TRIVY_CACHE_DIR:-$PWD/.cache/trivy}" TRIVY_NO_PROGRESS=true TRIVY_SKIP_VERSION_CHECK=true
mkdir -p ci-out/scan ci-out/sbom

trivy image --download-db-only --quiet
failed=()
while IFS=$'\t' read -r name _; do
  [[ -z "$name" || "$name" == \#* ]] && continue
  digest="$(tr -d '[:space:]' < "ci-out/digests/$name")"
  ref="$CI_REGISTRY_IMAGE/$name@$digest"
  rc=0
  trivy image --skip-db-update --quiet --severity CRITICAL,HIGH --ignore-unfixed --ignorefile .trivyignore \
    --format json --output "ci-out/scan/$name.trivy.json" --exit-code 1 "$ref" || rc=$?
  summary="$(python3 -c '
import json, sys, collections
d = json.load(open(sys.argv[1]))
c = collections.Counter(v["Severity"] for r in d.get("Results") or [] for v in r.get("Vulnerabilities") or [])
print(" ".join(f"{k}={c[k]}" for k in ("CRITICAL", "HIGH")))' "ci-out/scan/$name.trivy.json")"
  syft scan --quiet "registry:$ref" -o "cyclonedx-json=ci-out/sbom/$name.cdx.json" \
    || { echo "scan $name: syft could not produce the SBOM (exit $?)" >&2; exit 1; }
  if [[ $rc -eq 0 ]]; then echo "scan $name: ok ($summary fixable; SBOM written)"
  elif [[ $rc -eq 1 ]]; then echo "scan $name: FAIL ($summary fixable)"; failed+=("$name")
  else echo "scan $name: trivy error (exit $rc)" >&2; exit "$rc"; fi
done < ci/images.tsv

if [[ ${#failed[@]} -gt 0 ]]; then
  echo
  echo "scan: fixable CRITICAL/HIGH in: ${failed[*]}" >&2
  for name in "${failed[@]}"; do
    python3 - "ci-out/scan/$name.trivy.json" "$name" <<'PY' >&2
import json, sys
path, name = sys.argv[1], sys.argv[2]
for result in json.load(open(path)).get("Results") or []:
    for v in result.get("Vulnerabilities") or []:
        print(f"  {name}: {v['Severity']:8} {v['VulnerabilityID']:20} {v['PkgName']} "
              f"{v.get('InstalledVersion', '')} -> {v.get('FixedVersion', '')}  ({result.get('Target', '')})")
PY
  done
  echo "scan: update the base image/dependency, or add a time-boxed exception to .trivyignore (ci/check-exceptions.sh)" >&2
  exit 1
fi
echo "scan: all $(find ci-out/sbom -name "*.cdx.json" | wc -l | tr -d ' ') images clean of fixable CRITICAL/HIGH; SBOMs in ci-out/sbom"
