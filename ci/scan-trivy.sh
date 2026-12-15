#!/usr/bin/env bash
# PROJECT.md §9.2 scan:trivy / §3 supply chain (Phase 10): for each image digest this pipeline deploys
# (ci-out/digests, from plan:images and build:images):
#   - Trivy image scan: fails on CRITICAL/HIGH vulnerabilities that have a fix (--ignore-unfixed). Accepted exceptions
#     live in .trivyignore with an expiry date and a ticket (ci/check-exceptions.sh).
#   - Syft CycloneDX SBOM per image -> ci-out/sbom/<image>.cdx.json (pipeline artifact; cosign attestation follows MB-13).
#   ci/scan-trivy.sh [image...]      default: every image in ci/images.tsv (the CI job passes its matrix $IMAGE, 10e)
# Reuse (slice 10e): a digest whose scan PASSED within SCAN_CACHE_MAX_AGE_MIN (default 1440 = 24 h; new vulnerability
# data reaches a reused image within a day) is not rescanned: its report and SBOM come from the job cache
# (.cache/scan/<image>/<digest>/). Failures are never cached. REBUILD_ALL=1 (scheduled pipeline) or SCAN_FORCE=1 rescans.
# Reports: ci-out/scan/<image>.trivy.json and a per-image summary line. Registry auth: CI_REGISTRY_USER/PASSWORD (job
# token), passed to both tools through their documented environment variables, never on the command line.
set -euo pipefail
cd "$(dirname "$0")/.."
: "${CI_REGISTRY:?}" "${CI_REGISTRY_USER:?}" "${CI_REGISTRY_PASSWORD:?}" "${CI_REGISTRY_IMAGE:?}"
export TRIVY_USERNAME="$CI_REGISTRY_USER" TRIVY_PASSWORD="$CI_REGISTRY_PASSWORD"
export SYFT_REGISTRY_AUTH_AUTHORITY="$CI_REGISTRY" SYFT_REGISTRY_AUTH_USERNAME="$CI_REGISTRY_USER" \
  SYFT_REGISTRY_AUTH_PASSWORD="$CI_REGISTRY_PASSWORD"
export TRIVY_CACHE_DIR="${TRIVY_CACHE_DIR:-$PWD/.cache/trivy}" TRIVY_NO_PROGRESS=true TRIVY_SKIP_VERSION_CHECK=true
cache="${SCAN_CACHE_DIR:-.cache/scan}"
max_age="${SCAN_CACHE_MAX_AGE_MIN:-1440}"
force=0; [[ "${REBUILD_ALL:-0}" == 1 || "${SCAN_FORCE:-0}" == 1 ]] && force=1
mkdir -p ci-out/scan ci-out/sbom "$cache"

images=("$@")
if [[ ${#images[@]} -eq 0 ]]; then
  while IFS=$'\t' read -r name _; do
    [[ -z "$name" || "$name" == \#* ]] && continue
    images+=("$name")
  done < ci/images.tsv
fi

# Tools are installed on the first digest that needs a real scan (CI); a run that only reuses reports installs nothing.
tools_ready=0
ensure_tools() {
  [[ $tools_ready -eq 1 ]] && return 0
  if ! command -v trivy >/dev/null || ! command -v syft >/dev/null; then
    if command -v apt-get >/dev/null && ! command -v curl >/dev/null; then
      apt-get update -qq && apt-get install -y -qq --no-install-recommends git curl ca-certificates >/dev/null
    fi
    INSTALL_ONLY="trivy syft" ./ci/install-k8s-tools.sh
  fi
  tools_ready=1
}

db_ready=0
failed=()
for name in "${images[@]}"; do
  [[ "$name" =~ ^[a-z][a-z-]*$ ]] || { echo "scan: bad image name '$name'" >&2; exit 2; }
  digest="$(tr -d '[:space:]' < "ci-out/digests/$name")"
  [[ "$digest" =~ ^sha256:[0-9a-f]{64}$ ]] || { echo "scan $name: malformed digest" >&2; exit 1; }
  hit="$cache/$name/${digest#sha256:}"
  if [[ $force -eq 0 && -f "$hit/passed" && -n "$(find "$hit/passed" -mmin "-$max_age" 2>/dev/null)" ]]; then
    cp "$hit/trivy.json" "ci-out/scan/$name.trivy.json"
    cp "$hit/sbom.cdx.json" "ci-out/sbom/$name.cdx.json"
    echo "scan $name: ok (digest unchanged and passed within ${max_age} min: report and SBOM reused)"
    continue
  fi
  ensure_tools
  if [[ $db_ready -eq 0 ]]; then trivy image --download-db-only --quiet; db_ready=1; fi
  ref="$CI_REGISTRY_IMAGE/$name@$digest"
  rc=0
  trivy image --skip-db-update --quiet --severity CRITICAL,HIGH --ignore-unfixed --ignorefile .trivyignore \
    --secret-config ci/trivy-secret.yaml \
    --format json --output "ci-out/scan/$name.trivy.json" --exit-code 1 "$ref" || rc=$?
  summary="$(python3 -c '
import json, sys, collections
d = json.load(open(sys.argv[1]))
c = collections.Counter(v["Severity"] for r in d.get("Results") or [] for v in r.get("Vulnerabilities") or [])
print(" ".join(f"{k}={c[k]}" for k in ("CRITICAL", "HIGH")))' "ci-out/scan/$name.trivy.json")"
  syft scan --quiet "registry:$ref" -o "cyclonedx-json=ci-out/sbom/$name.cdx.json" \
    || { echo "scan $name: syft could not produce the SBOM (exit $?)" >&2; exit 1; }
  if [[ $rc -eq 0 ]]; then
    echo "scan $name: ok ($summary fixable; SBOM written)"
    mkdir -p "$hit"
    cp "ci-out/scan/$name.trivy.json" "$hit/trivy.json"
    cp "ci-out/sbom/$name.cdx.json" "$hit/sbom.cdx.json"
    touch "$hit/passed"
  elif [[ $rc -eq 1 ]]; then echo "scan $name: FAIL ($summary fixable)"; failed+=("$name")
  else echo "scan $name: trivy error (exit $rc)" >&2; exit "$rc"; fi
done
# keep the cache bounded: drop results past the reuse window
find "$cache" -mindepth 2 -maxdepth 2 -type d -mmin "+$max_age" -exec rm -rf {} + 2>/dev/null || true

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
echo "scan: ${#images[@]} image(s) clean of fixable CRITICAL/HIGH; SBOMs in ci-out/sbom"
