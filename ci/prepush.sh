#!/usr/bin/env bash
# Local pre-push gates (owner decision 2026-12-14): the checks that failed pipelines on new code and cost a 70-minute run
# each to find (check:sast in 198, lint:manifests in 196), run on the workstation before a push:
#   1. GitLab SAST: the pinned Semgrep analyzer image of the semgrep-sast job, then the blocking gate of check:sast
#      (ci/check-sast-reports.sh) on its report;
#   2. sast:custom: the project's own Semgrep rules (ci/scan-sast-custom.sh) in the same image;
#   3. lint:manifests: ci/lint-k8s.sh (kustomize | kubeconform, isolation, trivy config, the dev quota budget).
# SonarQube cannot run locally; the rules that recur on new code are listed in the ci-triage skill.
#   make prepush            (or: ci/prepush.sh [--skip-k8s])
# Needs Docker. Nothing leaves the machine (--metrics=off, no rule downloads). Reports go to ci-out/prepush/.
set -euo pipefail
cd "$(dirname "$0")/.."
skip_k8s=0
[[ "${1:-}" == "--skip-k8s" ]] && skip_k8s=1
out=ci-out/prepush
mkdir -p "$out"

# The image is read from the job definition, so this check never drifts from the pipeline's.
image="$(grep -o 'registry.gitlab.com/security-products/semgrep:[^"]*' .gitlab-ci.yml | head -n 1)"
[[ -n "$image" ]] || { echo "prepush: semgrep image not found in .gitlab-ci.yml" >&2; exit 1; }

echo "prepush: [1/3] GitLab SAST (semgrep analyzer, $image)"
# The analyzer writes gl-sast-report.json into the project directory; it runs on a throwaway copy of the tracked files,
# so the working tree is never written to and untracked files (.env, scratch) are never scanned or mounted.
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
git ls-files -z | tar --null -T - -cf - | tar -xf - -C "$work"   # tracked files as they are now (uncommitted edits too)
docker run --rm -v "$work:/src" -w /src -e CI_PROJECT_DIR=/src \
  -e SAST_EXCLUDED_PATHS="spec, test, tests, tmp" -e SECURE_LOG_LEVEL=warn \
  --entrypoint "" "$image" /analyzer run >"$out/semgrep-analyzer.log" 2>&1 ||
  { tail -20 "$out/semgrep-analyzer.log" >&2; echo "prepush: the semgrep analyzer failed" >&2; exit 1; }
cp "$work/gl-sast-report.json" "$out/semgrep.json"
ci/check-sast-reports.sh "$out/semgrep.json"

echo "prepush: [2/3] sast:custom (project rules)"
docker run --rm -v "$work:/src:ro" -w /src --entrypoint sh "$image" ci/scan-sast-custom.sh

if [[ "$skip_k8s" == 1 ]]; then
  echo "prepush: [3/3] lint:manifests skipped (--skip-k8s)"
else
  echo "prepush: [3/3] lint:manifests (ci/lint-k8s.sh)"
  ci/lint-k8s.sh
fi
echo "prepush: all gates passed"
