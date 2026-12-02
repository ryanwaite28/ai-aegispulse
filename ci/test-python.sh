#!/usr/bin/env bash
# pytest across the workspace; JUnit XML -> ci-out/junit/python/ (GitLab test report + Allure).
# Exit code 5 (no tests collected) is accepted until Phase 1 adds suites.
set -euo pipefail
cd "$(dirname "$0")/.."
uv sync --frozen --all-groups
mkdir -p ci-out/junit/python
set +e; uv run pytest -q --junitxml=ci-out/junit/python/pytest.xml -o junit_family=xunit2; rc=$?; set -e
if [[ $rc -eq 5 ]]; then echo "test-python: no Python test suites yet (Phase 1)"; exit 0; fi
exit $rc
