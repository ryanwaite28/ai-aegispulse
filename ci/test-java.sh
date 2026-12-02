#!/usr/bin/env bash
# Gradle check (JUnit 5, ArchUnit). Gradle's JUnit XML per module -> ci-out/junit/java/ (GitLab test report + Allure),
# collected even when a test fails.
set -euo pipefail
cd "$(dirname "$0")/.."
collect() {
  mkdir -p ci-out/junit/java
  while IFS= read -r f; do
    module="$(echo "$f" | sed 's|^\./||; s|/build/test-results/.*||; s|/|-|g')"
    cp "$f" "ci-out/junit/java/$module-$(basename "$f")"
  done < <(find . -path '*/build/test-results/*' -name 'TEST-*.xml' -not -path './ci-out/*')
}
trap collect EXIT
./gradlew --no-daemon check
echo "test-java: OK"
