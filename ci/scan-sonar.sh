#!/usr/bin/env bash
# PROJECT.md §9.2 sonarqube / NFR-14 (ADR-0024): SonarQube analysis of the monorepo with the quality gate (wait=true),
# on the shared in-cluster SonarQube. Coverage comes from the test jobs' artifacts (ci-out/coverage/{node,java,python});
# Java bytecode is compiled here, because shipping classes between jobs exceeds the 1 MB artifact limit (MB-23).
# Coverage for runtimes whose tests did not run in this pipeline is carried over (ci/coverage-carry.sh).
# Token: SONARQUBE_TOKEN from the job environment or Infisical (ci/lib/infisical_secrets.py, allowlisted), handed to
# the scanner as SONAR_TOKEN in its environment only. Exit 2 = not configured (allowed failure); scanner errors and a
# failed quality gate exit 1.
set -euo pipefail
cd "$(dirname "$0")/.."
host="${SONAR_HOST_URL:-http://sonarqube-sonarqube.sonarqube.svc.cluster.local:9000}"
read -r scanner node < <(ci/install-sonar-scanner.sh)
# shellcheck source=ci/lib/gradle-warmup.sh
. ci/lib/gradle-warmup.sh
gradle_warmup
./gradlew --no-daemon -q classes testClasses

ci/coverage-carry.sh # runtimes whose tests did not run in this pipeline reuse their last reports
shopt -s nullglob
lcov=(ci-out/coverage/node/*.lcov); jacoco=(ci-out/coverage/java/*.xml); pycov=(ci-out/coverage/python/*.xml)
join() { local IFS=,; echo "$*"; }
args=(-Dsonar.host.url="$host" -Dsonar.qualitygate.wait=true -Dsonar.qualitygate.timeout=600 -Dsonar.scm.provider=git
  -Dsonar.nodejs.executable="$PWD/$node")
[[ -n "${CI_COMMIT_SHA:-}" ]] && args+=(-Dsonar.projectVersion="${CI_COMMIT_SHORT_SHA:-}" -Dsonar.scm.revision="$CI_COMMIT_SHA")
[[ ${#lcov[@]} -gt 0 ]] && args+=(-Dsonar.javascript.lcov.reportPaths="$(join "${lcov[@]}")")
[[ ${#jacoco[@]} -gt 0 ]] && args+=(-Dsonar.coverage.jacoco.xmlReportPaths="$(join "${jacoco[@]}")")
[[ ${#pycov[@]} -gt 0 ]] && args+=(-Dsonar.python.coverage.reportPaths="$(join "${pycov[@]}")")
echo "sonar: coverage reports: node ${#lcov[@]}, java ${#jacoco[@]}, python ${#pycov[@]}"

# The scanner exits 2 on configuration errors; map that to 1 so only "not configured" (no token) is an allowed failure.
# shellcheck disable=SC2016 # expanded by the inner bash, inside the environment that holds the token
python3 ci/lib/infisical_secrets.py run SONARQUBE_TOKEN -- bash -c \
  'SONAR_TOKEN="$SONARQUBE_TOKEN" "$0" "$@"; rc=$?; [[ $rc -eq 2 ]] && exit 1; exit $rc' "$scanner" "${args[@]}"
