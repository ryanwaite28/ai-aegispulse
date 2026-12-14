#!/usr/bin/env bash
# PROJECT.md §9 eval:models (FR-EVAL-02/03): the golden-dataset evaluation of extraction, scanner and scoring, gated
# by the absolute bars and eval/baseline.json (eval/runner/gate.py). The report goes to ci-out/eval/ (job artifact);
# the exit code is the gate's. The FR-EVAL-04 suites run against dev in verify:dev:smoke, not here (no stack).
set -euo pipefail
cd "$(dirname "$0")/.."
uv sync --frozen --all-groups
uv run python -m eval.runner.evaluate --git-sha "${CI_COMMIT_SHA:-0000000}" --out ci-out/eval
