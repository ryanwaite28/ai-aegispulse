#!/usr/bin/env bash
# Unit suites of every workspace package (vitest). JUnit XML per package -> ci-out/junit/node/ (GitLab test report +
# Allure, ci/lib/report_upload.py), collected even when a suite fails.
set -euo pipefail
cd "$(dirname "$0")/.."
collect() {
  mkdir -p ci-out/junit/node
  while IFS= read -r f; do
    name="$(dirname "$f" | sed 's|^\./||; s|/|-|g')"
    mv "$f" "ci-out/junit/node/$name.xml"
  done < <(find . -name junit.xml -not -path '*/node_modules/*' -not -path './ci-out/*')
}
trap collect EXIT
pnpm install --frozen-lockfile --prefer-offline
pnpm run build:kits
pnpm -r --if-present run test --reporter=default --reporter=junit --outputFile.junit=junit.xml
echo "test-node: OK"
