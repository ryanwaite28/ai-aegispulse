#!/usr/bin/env bash
# pytest across the workspace; JUnit XML -> ci-out/junit/python/ (GitLab test report + Allure), coverage XML ->
# ci-out/coverage/python/ (SonarQube, ADR-0024; sources in [tool.coverage.run]).
# Exit code 5 (no tests collected) is accepted until Phase 1 adds suites.
set -euo pipefail
cd "$(dirname "$0")/.."
uv sync --frozen --all-groups
mkdir -p ci-out/junit/python ci-out/coverage/python
set +e
uv run pytest -q --junitxml=ci-out/junit/python/pytest.xml -o junit_family=xunit2 \
  --cov --cov-report=xml:ci-out/coverage/python/coverage.xml
rc=$?
set -e
if [[ $rc -eq 5 ]]; then echo "test-python: no Python test suites yet (Phase 1)"; exit 0; fi
exit $rc
