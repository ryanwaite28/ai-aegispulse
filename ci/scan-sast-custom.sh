#!/bin/sh
# PROJECT.md §9.2 sast:custom (Phase 10): the project's own static-analysis rules (ci/semgrep/rules/aegispulse.yaml):
#   1. secrets, signatures, MACs and tokens are compared in constant time;
#   2. no value is interpolated, concatenated or appended into SQL text;
#   3. no object-storage key is built from a file name.
# First the rules are tested against their fixtures (ci/semgrep/tests/aegispulse.{ts,py,java}: every `ruleid:` line must be
# reported and no `ok:` line), then the code is scanned. Any finding fails the job. An exception is a
# `nosemgrep: <rule id>` comment on the line above, with the reason next to it.
#   sh ci/scan-sast-custom.sh
# Runs with the semgrep of the pinned GitLab analyzer image (no extra tool; that image has no bash, hence sh). Locally:
#   docker run --rm -v "$PWD:/src:ro" -w /src --entrypoint sh <the semgrep-sast image of .gitlab-ci.yml> ci/scan-sast-custom.sh
# No rules are downloaded and nothing is sent anywhere (--metrics=off, local config only).
set -eu
cd "$(dirname "$0")/.."
rules=ci/semgrep/rules
echo "sast-custom: semgrep $(semgrep --version 2>/dev/null | tail -n 1)"
echo "sast-custom: testing the rules against their fixtures"
semgrep --test --metrics=off --disable-version-check --config "$rules" ci/semgrep/tests
echo "sast-custom: scanning"
semgrep scan --config "$rules" --metrics=off --disable-version-check --error --quiet \
  --exclude ci/semgrep --exclude generated --exclude node_modules --exclude dist --exclude build --exclude .venv \
  gateway services packages workers apps scripts ci
echo "sast-custom: no finding"
