#!/usr/bin/env bash
# PROJECT.md §3 supply chain / §9.2 dependency scanning. GitLab Dependency Scanning is an Ultimate feature (its template
# jobs require $GITLAB_FEATURES =~ dependency_scanning, which this CE instance never sets), so Trivy scans the lockfiles
# instead: pnpm-lock.yaml (incl. the console bundle and tooling that no image scan sees) and uv.lock. Java dependencies
# have no Gradle lockfile; they are covered by the image scan of the built JARs (ci/scan-trivy.sh).
# Fails on fixable CRITICAL/HIGH; exceptions in .trivyignore (time-boxed, ci/check-exceptions.sh).
set -euo pipefail
cd "$(dirname "$0")/.."
export TRIVY_CACHE_DIR="${TRIVY_CACHE_DIR:-$PWD/.cache/trivy}" TRIVY_NO_PROGRESS=true TRIVY_SKIP_VERSION_CHECK=true
mkdir -p ci-out/scan
rc=0
trivy fs --quiet --scanners vuln --severity CRITICAL,HIGH --ignore-unfixed --ignorefile .trivyignore \
  --skip-dirs node_modules --skip-dirs .venv --format json --output ci-out/scan/deps.trivy.json --exit-code 1 . || rc=$?
python3 - ci-out/scan/deps.trivy.json <<'PY'
import json, sys
d = json.load(open(sys.argv[1]))
n = 0
for r in d.get("Results") or []:
    for v in r.get("Vulnerabilities") or []:
        n += 1
        print(f"  {r.get('Target')}: {v['Severity']:<8} {v['VulnerabilityID']:<20} {v['PkgName']} {v.get('InstalledVersion','')} -> {v.get('FixedVersion','')}")
targets = [r.get("Target") for r in d.get("Results") or []]
print(f"scan-deps: {len(targets)} lockfile(s) scanned, {n} fixable CRITICAL/HIGH")
PY
exit "$rc"
