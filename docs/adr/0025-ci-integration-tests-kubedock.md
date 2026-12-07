# ADR-0025 — Integration suites in CI through kubedock (Testcontainers without a Docker daemon)

- **Status:** Accepted
- **Date:** 2026-12-07
- **Deciders:** Ryan M. Waite
- **PROJECT.md sections affected:** §3 (NFR-14), §9.2 (pipeline), §9.3 (runners), §11 (Phase 10), §14 (tests); `docs/runbooks/manual-bootstrap.md` (MB-25)
- **Related FR/NFR:** NFR-14 (quality gates and coverage), NFR-02 (idempotency proofs live in the integration suites)

## Context
- NFR-14 sets coverage thresholds (75% overall per runtime, 85% for service and domain layers). The pipeline runs unit tests only, and SonarQube showed at most 35.7% with all three runtimes reporting (2026-12-07). The gate on the shared server is the default one and checks new code only. The thresholds are not enforced and could not be met.
- The code that the unit suites do not reach (repositories, outbox, consumers, RLS) is covered by the integration suites: 17 Node files, 3 Java classes and the Python suites, all on Testcontainers, run locally with `make test-integration`.
- Testcontainers needs a Docker API. CI jobs are unprivileged pods on k3s, and the project forbids privileged containers (§12; ADR-0022 chose kaniko for the same reason).
- All three runtimes also build `aegispulse-migrate:test` from `deploy/docker/migrate.Dockerfile` during the tests.
- Owner decision (2026-12-07): run the integration suites in CI and count their coverage.

## Decision
We will run the integration suites in CI through **kubedock** (v0.23.0, pinned and sha256-verified): a small server inside the job pod that implements the Docker API by creating pods in one dedicated namespace.

1. **Runtime:** the job starts `kubedock server` in its own pod and points Testcontainers at it (`DOCKER_HOST=tcp://127.0.0.1:2475`, Ryuk disabled; kubedock removes its pods on exit and reaps leftovers).
2. **Namespace:** containers become pods in `aegispulse-ci-it`: no application secrets, a ResourceQuota, default-deny NetworkPolicies that allow traffic inside the namespace and from the CI job pods only, and the `restricted`-compatible settings the images allow.
3. **Identity:** a dedicated ServiceAccount, `aegispulse-ci-it` in `gitlab-runner`, holds a Role in `aegispulse-ci-it` only (pods, pods/log, pods/exec, pods/portforward, services, configmaps). Only the `aegis-build` runner may hand it to a job (`service_account_overwrite_allowed`), and only the integration jobs ask for it. No other CI job gains any Kubernetes permission.
4. **Images:** kubedock cannot build images. The tests take the migrate image from `MIGRATE_IMAGE` (the digest this pipeline built or reused); without the variable they build it as before. Third-party images are the ones the tests already pin.
5. **Same tests locally and in CI.** Local runs keep using Docker. The suites change only where the two runtimes differ (below), and each change is valid on both.
6. **Pipeline order:** `test:integration:{node,java,python}` run after the migrate image exists and before `sonarqube`, which takes their coverage with the unit coverage. `deploy:dev` keeps needing every gate.

Differences found in the spike, and how the suites absorb them:

| Docker behaviour | kubedock | Change |
|---|---|---|
| `fromDockerfile(...).build()` | not implemented (HTTP 501) | `MIGRATE_IMAGE` names a prebuilt image |
| a network alias is private to its network | an alias is a Service name, unique in the namespace | aliases get a random suffix per start |
| files are copied into a created container before it starts | the copy starts the container | kubedock runs with `--pre-archive` |
| image `HEALTHCHECK`s run (the MongoDB module initiates its replica set in one) | health checks do not run | the helper initiates the replica set with an explicit `exec` |
| mapped ports on the Docker host | port-forward (outside the cluster) or `--reverse-proxy` (inside) | CI uses `--reverse-proxy` |
| a created network has an id and must be removed | the network has no id (docker-py: `NullResource` on remove) | the Python fixture removes a network only when it has an id (pipeline 169) |
| a mapped port refuses connections until the service listens | the proxy accepts at once; the client then times out instead of being refused | readiness comes from the service's log line, then the suite's own connection retry (pipeline 168: the Python RabbitMQ module treats a handshake timeout as fatal) |

## Options considered
| Option | Pros | Cons |
|---|---|---|
| A (chosen): kubedock | No privileged pod. The same tests run locally and in CI. No second code path in the suites. | A new CI component implementing part of the Docker API. CI jobs with one ServiceAccount can create pods in one namespace. Tests must avoid the five differences above. |
| B: dependencies as job sidecars (`services:`) | No new component and no cluster change | A second "external dependencies" mode in the Node, Java and Python helpers; migrations run by the job; state shared between test files. CI and local runs take different paths, so a green pipeline proves less. |
| C: Docker-in-Docker | Tests unchanged | Privileged CI pods on a node that hosts the data stores. Contradicts §12 and the reasoning of ADR-0022. |
| D: leave coverage unit-only and lower the thresholds | No work | Weakens NFR-14; rejected by the owner. |

## Consequences
- Positive:
  - The integration suites, which hold the idempotency, RLS, outbox and DLQ proofs, gate every deploy instead of running only on a workstation.
  - Coverage in SonarQube reflects what is tested, so NFR-14's thresholds can be measured and then enforced.
- Negative / accepted risks:
  - **Pod creation from CI.** A job that holds the `aegispulse-ci-it` ServiceAccount can run arbitrary images in that namespace. Bounded by: one runner, one namespace, no secrets there except the registry pull secret, quota, NetworkPolicies, no host access.
  - **kubedock is not Docker.** A test that relies on behaviour outside its subset fails in CI while passing locally. The table above is the known list; new cases are fixed in the helpers, never by skipping the test in CI.
  - **kubedock reads `~/.kube/config` by default and ignores `KUBECONFIG`.** Outside the cluster it must be started with an explicit `--kubeconfig` (the spike's first start addressed the wrong cluster; its one request failed and nothing was created). In CI it uses the pod's ServiceAccount.
  - **Pipeline time and load** on `optiplex-tower`, which runs the jobs and their pods. Measured after the first runs.
  - **One namespace, concurrent jobs.** Three integration jobs share it; resources are labelled per kubedock instance and aliases are unique.
- Follow-up work (Phase 10, slice 10h):
  - MB-25 (owner): the namespace, ServiceAccount, Role, quota, NetworkPolicies and pull secret (`deploy/bootstrap/ci-integration/`), and the `aegis-build` runner's `service_account_overwrite_allowed`.
  - `ci/install-kubedock.sh`, `ci/test-integration.sh`, the three jobs, coverage outputs, pipeline order.
  - `MIGRATE_IMAGE` and unique aliases in the Java and Python suites and in `tests/migrations`.
  - Then: a cumulative new-code baseline and a custom quality gate with the NFR-14 thresholds (shared SonarQube, owner step).

## Verification
- **Spike, 2026-12-07, local k3d cluster (`aegispulse-local`), kubedock 0.23.0 outside the cluster with `--port-forward --pre-archive`:**
  - `packages/contracts`: 5 of 5 (RabbitMQ).
  - `packages/ts-platform`: 28 of 28 (RabbitMQ with `exec`; PostgreSQL with the init script, the migrate image as a one-shot container, and a network alias).
  - `services/events`: 32 of 32 (MongoDB replica set, RabbitMQ).
  - `services/files`: all but 3 tests of one file; the same 3 fail on plain Docker on that workstation (its Node is 22, the project pins 24), so they do not concern kubedock.
  - Not run in the spike: `services/ingestion`, `tests/migrations`, the Java and Python suites.
- **The helper changes on plain Docker:** `packages/ts-platform` 28 of 28, `services/events` 32 of 32.
- **In the pipeline:** the three jobs pass on `feature/project`; `sonarqube` reports integration coverage; no pod is left in `aegispulse-ci-it` after a pipeline; no data-store pod restarts on the node during the jobs.
