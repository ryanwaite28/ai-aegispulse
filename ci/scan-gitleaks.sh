#!/usr/bin/env bash
# Full-history scan on the default branch; commit-range scan on merge requests (ADR-0007).
# Report: ci-out/scan/gitleaks.json (redacted: matched values are replaced, ADR-0024 DefectDojo import).
set -euo pipefail
cd "$(dirname "$0")/.."
mkdir -p ci-out/scan
report=(--report-format json --report-path ci-out/scan/gitleaks.json)
if [[ -n "${CI_MERGE_REQUEST_DIFF_BASE_SHA:-}" ]]; then
  gitleaks git --redact --no-banner --config .gitleaks.toml "${report[@]}" --log-opts="${CI_MERGE_REQUEST_DIFF_BASE_SHA}..HEAD"
else
  gitleaks git --redact --no-banner --config .gitleaks.toml "${report[@]}"
fi
echo "scan-gitleaks: OK"
