#!/usr/bin/env bash
# PROJECT.md §9.2 test:integration:{node,java,python} (slice 10h, ADR-0025): the Testcontainers integration suites in
# CI. There is no Docker daemon; kubedock, started here inside the job pod, answers the Docker API by creating pods in
# namespace aegispulse-ci-it (the job runs as ServiceAccount aegispulse-ci-it, MB-25).
#   ci/test-integration.sh node|java|python
# The migrate image is the digest this pipeline built or reused (ci-out/digests/migrate); the suites take it from
# MIGRATE_IMAGE because kubedock cannot build images. JUnit XML -> ci-out/junit/<rt>/, coverage -> ci-out/coverage/<rt>/
# (file names end in "integration", next to the unit reports SonarQube already reads).
set -euo pipefail
cd "$(dirname "$0")/.."
rt="${1:-}"
[[ "$rt" == node || "$rt" == java || "$rt" == python ]] || { echo "usage: $0 node|java|python" >&2; exit 2; }
ns="${CI_IT_NAMESPACE:-aegispulse-ci-it}"
[[ -s ci-out/digests/migrate ]] || { echo "test-integration: ci-out/digests/migrate missing (needs plan:images / build:images)" >&2; exit 1; }
digest="$(cat ci-out/digests/migrate)"
export MIGRATE_IMAGE="${CI_REGISTRY_IMAGE:?}/migrate@$digest"
echo "test-integration [$rt]: migrate image $MIGRATE_IMAGE"

kubedock="$(ci/install-kubedock.sh)"
secret="ci-pull-${CI_JOB_ID:?}"
mkdir -p ci-out/kubedock "ci-out/junit/$rt" "ci-out/coverage/$rt"
kd_pid=""
# shellcheck disable=SC2329 # runs from the EXIT trap
cleanup() {
  # SIGTERM makes kubedock delete the pods, Services and ConfigMaps it created.
  if [[ -n "$kd_pid" ]] && kill -0 "$kd_pid" 2>/dev/null; then kill "$kd_pid" 2>/dev/null || true; wait "$kd_pid" 2>/dev/null || true; fi
  ci/lib/k8s-pull-secret.sh delete "$ns" "$secret" || true
}
trap cleanup EXIT
ci/lib/k8s-pull-secret.sh create "$ns" "$secret"
# In the cluster kubedock uses the pod's ServiceAccount. --reverse-proxy: mapped ports listen in this pod.
# --pre-archive: files copied into a created container (init scripts) are in place before it starts.
# --request-*: test pods share nodes with other CI work; with the LimitRange's 100m they were starved (pipeline 168).
# --node-selector: test pods run on the storage node optiplex-tower (ADR-0015 addendum 2026-12-14), never on the
#   control-plane node (a RabbitMQ pod there lost its log stream 5 s after start, pipeline 170). Until pipeline 202 they
#   ran on the worker optiplex, which sat at 91-99% CPU through every pipeline (shared-runner jobs + dev pods), and the
#   three integration jobs failed at container start in every pipeline from 183 to 202; the tower ran at 14-45%.
# --pod-template: priority class ci-build-low (never preempts, evicted first), as the CI image builds on that node.
"$kubedock" server --namespace "$ns" --listen-addr 127.0.0.1:2475 --reverse-proxy --pre-archive --disable-dind \
  --image-pull-secrets "$secret" --timeout 5m --reapmax 30m --request-cpu 100m --request-memory 256Mi \
  --node-selector node-role.kubernetes.io/storage=true --pod-template ci/kubedock-pod-template.yaml \
  --label "aegispulse.io/ci-job=$CI_JOB_ID" > "ci-out/kubedock/$rt.log" 2>&1 &
kd_pid=$!
for _ in $(seq 1 30); do
  curl -fsS -m 2 http://127.0.0.1:2475/version >/dev/null 2>&1 && break
  kill -0 "$kd_pid" 2>/dev/null || { echo "test-integration: kubedock exited at start" >&2; tail -20 "ci-out/kubedock/$rt.log" >&2; exit 1; }
  sleep 1
done
curl -fsS -m 2 http://127.0.0.1:2475/version >/dev/null || { echo "test-integration: kubedock did not answer" >&2; exit 1; }
export DOCKER_HOST=tcp://127.0.0.1:2475 TESTCONTAINERS_RYUK_DISABLED=true TESTCONTAINERS_HOST_OVERRIDE=127.0.0.1

rc=0
case "$rt" in
  node)
    pnpm install --frozen-lockfile --prefer-offline
    pnpm run build:kits
    # One package at a time: every suite starts several pods, and the namespace has a quota.
    # --no-bail: every package runs and reports, so one pipeline shows all failures.
    pnpm -r --workspace-concurrency=1 --no-bail --if-present run test:integration --reporter=default --reporter=junit \
      --outputFile.junit=junit-integration.xml --coverage.enabled --coverage.provider=v8 --coverage.reporter=lcov \
      --coverage.reportsDirectory=coverage-integration || rc=$?
    while IFS= read -r f; do
      mv "$f" "ci-out/junit/node/$(dirname "$f" | sed 's|^\./||; s|/|-|g')-integration.xml"
    done < <(find . -name junit-integration.xml -not -path '*/node_modules/*' -not -path './ci-out/*')
    while IFS= read -r f; do
      pkg="$(dirname "$(dirname "$f")" | sed 's|^\./||')"
      sed "s|^SF:|SF:$pkg/|" "$f" > "ci-out/coverage/node/$(echo "$pkg" | tr / -)-integration.lcov"
    done < <(find . -path '*/coverage-integration/lcov.info' -not -path '*/node_modules/*' -not -path './ci-out/*')
    ;;
  java)
    # shellcheck source=ci/lib/gradle-warmup.sh
    . ci/lib/gradle-warmup.sh
    gradle_warmup
    # One module at a time (--no-parallel): with Gradle's parallel build, java-platform, registry and cases started their
    # Testcontainers at once and ran out of schedulable CPU on the storage node (pipeline 208: every test failed at
    # container start, "Insufficient cpu"; node and python, one suite at a time, passed).
    ./gradlew --no-daemon --no-parallel integrationTest || rc=$?
    while IFS= read -r f; do
      module="$(echo "$f" | sed 's|^\./||; s|/build/test-results/.*||; s|/|-|g')"
      cp "$f" "ci-out/junit/java/$module-integration-$(basename "$f")"
    done < <(find . -path '*/build/test-results/integrationTest/*' -name 'TEST-*.xml' -not -path './ci-out/*')
    while IFS= read -r f; do
      module="$(echo "$f" | sed 's|^\./||; s|/build/reports/.*||; s|/|-|g')"
      cp "$f" "ci-out/coverage/java/$module-integration.xml"
    done < <(find . -path '*/build/reports/jacoco/jacocoIntegrationTestReport/jacocoIntegrationTestReport.xml' -not -path './ci-out/*')
    ;;
  python)
    uv sync --frozen --all-groups
    uv run pytest -q -m integration packages/py-platform/tests/integration services/risk-scoring/tests/integration services/doc-extraction/tests/integration services/data-intel/tests/integration \
      --junitxml=ci-out/junit/python/pytest-integration.xml -o junit_family=xunit2 \
      --cov --cov-report=xml:ci-out/coverage/python/coverage-integration.xml || rc=$?
    ;;
esac
grep -cE '^E[0-9]{4} ' "ci-out/kubedock/$rt.log" | sed "s/^/test-integration [$rt]: kubedock error lines: /" || true
[[ $rc -eq 0 ]] && echo "test-integration [$rt]: OK" || echo "test-integration [$rt]: FAILED (exit $rc)" >&2
exit "$rc"
