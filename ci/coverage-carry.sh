#!/usr/bin/env bash
# NFR-14 / ADR-0024: keep SonarQube's coverage complete in pipelines that test only part of the monorepo.
# A test job runs only when its runtime's paths changed (rules:changes), so an analysis used to see coverage for those
# runtimes only: the project's coverage read 0–36% depending on the push (16 analyses up to 2026-12-07).
#   ci/coverage-carry.sh [fresh-root] [kept-root]     defaults: ci-out/coverage  ci-out/coverage-kept
# Per runtime (node, java, python):
#   - reports from this pipeline's test job  -> they replace the kept copy
#   - none in this pipeline, a kept copy     -> the kept copy is used for this analysis ("carried")
#   - neither                                -> nothing; the analysis has no coverage for that runtime
# A kept copy is still exact: the runtime's tests did not run because none of its paths changed since they last ran.
# The kept root is published as the sonarqube job's artifact and downloaded by the next pipeline (ci/scan-sonar.sh);
# the runners have no shared cache. Losing it only costs completeness until the tests run again.
set -euo pipefail
fresh_root="${1:-ci-out/coverage}"; kept_root="${2:-ci-out/coverage-kept}"
shopt -s nullglob
for rt in node java python; do
  fresh=("$fresh_root/$rt"/*); kept=("$kept_root/$rt"/*)
  if [[ ${#fresh[@]} -gt 0 ]]; then
    rm -rf "${kept_root:?}/$rt"; mkdir -p "$kept_root/$rt"
    cp "${fresh[@]}" "$kept_root/$rt/"
    echo "coverage: $rt ${#fresh[@]} report(s) from this pipeline"
  elif [[ ${#kept[@]} -gt 0 ]]; then
    mkdir -p "$fresh_root/$rt"
    cp "${kept[@]}" "$fresh_root/$rt/"
    echo "coverage: $rt ${#kept[@]} report(s) carried from the last pipeline that ran its tests"
  else
    echo "coverage: $rt none (no report in this pipeline and none kept)"
  fi
done
