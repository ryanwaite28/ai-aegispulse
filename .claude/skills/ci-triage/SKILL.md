---
name: ci-triage
description: AegisPulse pipeline and dev-verification triage. Use whenever a GitLab pipeline job fails or flakes (lint, tests, SonarQube gate, scans, deploy, smoke, ZAP, netpol, integration jobs), before proposing a fix; when watching a pipeline; when deciding whether to push; and when a failure only happens on dev. It gives the read commands, the order of checks, the known causes found so far, and the rule that a diagnosis needs a measurement.
---

# CI triage — AegisPulse

A full pipeline takes about 70 minutes and only one may run at a time. A wrong diagnosis therefore costs an hour. In pipelines 154–165 two fixes were pushed on a plausible story and both were wrong or incomplete; every cause that held was found by measuring. So: **measure first, then fix one thing, then verify the same measurement.**

## Tools (workstation, read-only)
`scripts/ciops/pipeline.py` reads GitLab; the token comes from `GITLAB_TOKEN_FILE` or `GITLAB_TOKEN` and the project from `GITLAB_PROJECT` (the numeric id; the path form is rejected by the proxy). Never print the token.

| Need | Command |
|---|---|
| Is a pipeline running? (check before every push) | `pipeline.py running` |
| Wait for a pipeline, then the job table | `pipeline.py watch [REV]` (run in the background) |
| Wait for some jobs only | `pipeline.py wait-jobs test:integration` |
| Job table now | `pipeline.py jobs [REV or #ID]` |
| A job's log, filtered | `pipeline.py log JOB_ID -g 'Test Files|FAIL|ERROR' -n 60` |
| One artifact file | `pipeline.py artifact JOB_ID ci-out/kubedock/node.log` |
| Retry a failed job (owner-authorized; nothing else is) | `pipeline.py retry JOB_ID --yes` |
| Measure dev while a job runs | `scripts/ciops/capture-dev.sh verify:dev:smoke <out-dir>` |

Starting any other job (a manual job, a new pipeline) needs the owner's go-ahead each time.

## Order of work
1. **Read the failing job's log first**, filtered to the failure, then the lines around it. Name the exact test, assertion and answer (status code, error code). If the test hides the answer (`expected 'undefined'`), improving the assertion is the first change.
2. **Classify** before touching code:
   - *Regression from the last change:* the job passed on the previous pipeline and the diff touches it.
   - *Gate on new code* (SonarQube): ask the server which condition failed (`qualitygates/project_status`, then `issues/search?inNewCodePeriod=true`). It is usually one issue or a duplicated block.
   - *Environment or load:* passes locally, fails on dev, or fails in a different place each run. Go to step 3.
   - *Tooling difference:* local Docker vs kubedock, local Node/JDK vs the pinned ones. See the tables below.
3. **For anything dev-only, capture while it runs.** Logs rotate within minutes on a busy ingress, and the gateway does not log requests. Start `capture-dev.sh` (background, with `caffeinate` on macOS) before the job starts, or retry the failed job with the capture running. Read `/livez` latency (the service itself), `/healthz` check durations (its dependencies), node and pod CPU, and ingress status with upstream time.
4. **State the cause with its evidence, or say it is not established.** "Readiness probe timed out twice" is an observation; "the files pod ran at its CPU limit for 27 s and `/livez` took 1.4 s" is a cause. Write both wrong turns and open questions into the CHANGELOG and the evidence file.
5. **One fix, then the same measurement again.** A green run is not proof for a timing problem; the before/after numbers are.
6. **Reproduce locally only if cheap, and count a failed reproduction as information** (it rules a suspect out), not as licence to guess.

## Before pushing
- `pipeline.py running` must exit 1. Exception: a fix for the pipeline that is failing right now.
- `make prepush` must pass (owner decision 2026-12-14): the GitLab Semgrep analyzer + the `check:sast` gate, `sast:custom` and `lint:manifests`, about 80 s with Docker. SonarQube cannot run locally: check new code, tests included, against the recurring rules in the table below.
- Batch local commits; every push is a 70-minute run and a dev deploy.
- Gate the push on the local checks with `&&`.
- Changes under `ci/` or `.gitlab-ci.yml` trigger every job. Docs-only pushes still run SonarQube and the deploy.
- The rollback drill must run on the pipeline whose deploy is current; do not push between a green pipeline and its drill.

## Known causes (check these before inventing a new one)
| Symptom | Cause | Where it was fixed |
|---|---|---|
| ZAP High on changing endpoints; HTML 503 with no upstream | ingress rate limit (20 requests/s per client IP; all CI traffic is one IP) | scan held to 16 requests/s; never raise the limit to pass |
| Smoke tests time out at 60 s in their first test | the test world (about 21 Argon2id operations) built inside a test | setup hook |
| 503 `DEPENDENCY_UNAVAILABLE` just after a deploy | first SERVICE token fetched on the first request | warm-up at start, 15 s issuance timeout |
| A service's API slow while it does background work | the pod at its CPU limit (`kubectl top` equals the limit, `/livez` slow) | pace the work (`services/files/src/domain/pacing.ts`), do not raise timeouts |
| A test asserts a state right after an async trigger | the saga won the race | assert the set of valid states |
| SonarQube gate fails on a small push | one new issue, or a duplicated block: "new code" is one push | fix the issue; shared code goes into the kit |
| SonarQube gate fails on new Python tests (`python:S5778`, 16 issues in pipeline 175) or on a `# noqa` with trailing text (`python:S7632`) | the gate counts issues in test code too: a `with pytest.raises(...)` block may contain exactly one call, and a suppression is `# noqa: CODE` with the reason on its own line | build the object under test and its arguments before the `with`; write this way from the start, the rules are active in the server's Sonar way profile |
| SonarQube coverage swings between pushes | only the runtimes tested in that pipeline report | `ci/coverage-carry.sh` (kept reports travel as the job's artifact) |
| `Cache file does not exist` | the runners have no shared cache | use artifacts, or accept the download |
| "waiting for resource: dev" | `resource_group: dev` serializes deploy, smoke, ZAP, netpol and the drill | by design |
| Registry `/livez` slow, logins about 2.5 s on dev | Argon2id at the pod's 1 CPU limit | sizing decision for the owner |
| No pipeline is created for a push ("job needs X, but X does not exist in the pipeline") | a job's `needs` names a job whose rules exclude it for that kind of pipeline; GitLab refuses the whole pipeline | `ci/lib/pipeline_rules.py` (in `check:guardrails`) catches it before the push; confirm for `main` with the lint dry run |
| Pipeline `failed` within a second, with no jobs and an empty `yaml_errors` (pipeline 238) | the same refusal as above for a push that matches only some path lists (only `tests/` files: the suite's rule matched, `plan:images`' did not). REST hides the message; GraphQL `pipeline(iid) { errorMessages { nodes { content } } }` gives it | `plan:images` also runs on the suites' path lists; `ci/lib/pipeline_rules.py` now tries a push of each path pattern on its own |
| `deploy:prod` says the commit has not passed dev verification | no promotion record for that commit (ADR-0026): its dev pipeline skipped the deploy (path rules) or a verification did not pass | run the commit's pipeline with `FULL_PIPELINE=1` on `feature/project`, never bypass the record |
| SonarQube gate, more rules that fail on new code (pipeline 178) | `docker:S7031` consecutive `RUN` instructions; `python:S1192` a string literal three times; `python:S7493` a synchronous file call (`open`, `os.fdopen`) inside `async def`; `python:S7632` again | one `RUN`; a constant; file work in a plain function called with `asyncio.to_thread`; read the issues with the SonarQube API through a port-forward before guessing |
| SonarQube gate fails on new Java (pipelines 255–256) | `java:S1481` an unused try-with-resources variable (`Scope ignored`); `java:S7466` a typed unnamed variable (`Scope _`); `java:S2077` SQL text concatenated at the `jdbc.sql(...)` call, even from a validated identifier | write `try (var _ = span.makeCurrent())`; build SQL that embeds a validated identifier once, in the constructor |
| Smoke: every `/v1/files/*` call answers 503 `DEPENDENCY_UNAVAILABLE` within ~100 ms, the rest of the suite passes | Files is unready because clamd is down: `kubectl -n aegispulse-dev get pod -l app.kubernetes.io/name=aegispulse-clamav` shows a restart; the container's `lastState` says `OOMKilled`; `logs --previous` ends at freshclam's `Testing database` (daily update, 24 h after the pod's start) | `TestDatabases no` (since pipeline 176). If it recurs, read `lastState` and the previous log before anything else; retry the smoke job once clamd is ready |
| `test:python`: `MemoryError` in tests that pass on the workstation (pipeline 179) | a test ran code in the pytest process that lowers `RLIMIT_AS` (the parser child's entry point); Linux enforces it for the rest of the run, macOS ignores it | never call a self-limiting entry point in-process: replace the limit in the test, check the real one in a child. Reproduce with the suite in the CI image (`docker run … uv sync --frozen --all-groups && uv run pytest`) |
| A trained artifact is not reproduced on the runner (pipeline 179) | platform-dependent tie-breaking (scikit-learn `max_features`) or optimizer digits | make the selection explicit and ordered, solve tightly, compare numbers within a stated tolerance; measure with `--platform linux/amd64` |
| A dev scan report names a prod host (`*.rmwhs.com`) | the tool took its targets from the OpenAPI `servers` list, which names every environment (pipeline 223, ZAP) | scan a copy pinned to the dev server (`ci/lib/zap_openapi.py pin`), and fail on any other host in the report (`check`); every tool gets an explicit base URL |
| Integration job: a dependency vanishes mid-suite, then `Read timed out` against kubedock (port 2475) | test pods unschedulable: `kubectl -n aegispulse-ci-it get events` shows `FailedScheduling ... Insufficient cpu` (pods are pinned to the worker node; three jobs share it) | pod requests 100m; if it recurs, run the three jobs one at a time |
| Integration job: connection accepted, then handshake timeout | kubedock's proxy accepts before the service listens | wait for the service's log line, then retry the connection |
| Integration jobs: `Container not accessible after 180000ms`, `ECONNREFUSED` right after a start, `Read timed out` on port 2475, with **no** warning event and every test pod `Running` (pipeline 183) | the worker node is CPU-saturated: `kubectl top node` showed `optiplex` at 98–99% of its 4 cores for the whole pipeline (shared-runner lint and test jobs plus dev pods) while `optiplex-tower` sat at 15–45%; test pods are pinned to the worker and request 100m, so the services inside start too slowly | measure with `kubectl top node` every 30 s during the jobs. Since 2026-12-14 (owner decision, ADR-0015 addendum) the test pods run on `optiplex-tower` at priority `ci-build-low`; if it recurs there, check that node's load and the data stores' latency. Pipeline 205 measured the tower's CPU *requests* running out (`FailedScheduling: Insufficient cpu` at ~50% use), so since then the three jobs run one at a time (`resource_group: ci-integration`); check `kubectl -n aegispulse-ci-it get events` for FailedScheduling first. The Java suite also runs with `--no-parallel` (Gradle's parallel build started three modules' containers at once, pipeline 208) |
| Python integration: every broker test errors with `INTERNAL_ERROR - Cannot declare quorum queue '…' in vhost '/'` (pipeline 214) | the RabbitMQ test container answered before its quorum-queue (Ra) system was ready; the same code passed in pipeline 213, and a retry of the job passed (260 s) | retry the job once; if it recurs, make the broker fixture wait for `rabbitmq-diagnostics check_running` plus a quorum-queue declare before the suite starts |
| Java integration: every suite fails at context load with `ContainerLaunchException` / `RetryCountExceededException`, kubedock shows container starts of 18–20 s and then nothing for a minute (pipeline 213) | a test container did not become ready within Testcontainers' wait; the next pipeline passed with no change to the Java code; not measured | run the next pipeline with the node/events capture (`kubectl top node`, `get events -n aegispulse-ci-it` every 15 s) before changing anything |
| `test:python`: route tests answer 401 in CI but pass locally (pipeline 202) | a test token built at import (`AUTH = {...token()}`) expired (exp +600 s) before the tests ran in a ~30-minute job | build tokens per test; never at module level |
| Smoke: the first `POST /v1/files/uploads/init` after a deploy that restarted files answers 503, every later file test passes (pipeline 185) | the first init of a new files pod took 3.12 s against the gateway's 3 s timeout (ingress log: upstream time 3.122, then 0.074 for the next). Which step is cold is not established; leads: the signing-key fetch for the first user token, the first presign | open. Read the ingress log's upstream time first; retrying the job passes because the pod is warm, which proves nothing |
| `scan:images` says `FAIL (CRITICAL=0 HIGH=0 fixable)` (pipeline 186) | the failure is a secret finding, not a vulnerability: the summary counts vulnerabilities only. Read `ci-out/scan/<image>.trivy.json` (`Results[].Secrets`). In 186: docstrings of a new dependency matched `gcp-service-account` | a path-limited allow rule in `ci/trivy-secret.yaml`, after checking that a planted secret elsewhere is still reported; reproduce with `trivy image` on the locally built image |
| Node integration: `topology-assert` (or any RabbitMQ start) fails with `Log stream ended and message "Server startup complete" was not received` (pipelines 217, 218, 220) | kubedock answered the log-follow request, then ended the stream within milliseconds, before RabbitMQ logged its startup line; the broker itself was fine | RabbitMQ containers wait on the management API port-listener check (`Wait.forHttp("/api/health/checks/port-listener/5672", 15672)`), not the log; never a `rabbitmq-diagnostics` exec before start (it creates the Erlang cookie as root and the broker crashes with `eacces`) |
| A job on the `aegis-build` runner fails as a system failure after ~600 s: "timed out waiting for pod to start", `FailedScheduling ... Insufficient cpu` on optiplex-tower (pipeline 221; likely the `runner_system_failure` builds of 219 and 220) | each job pod reserved 1000m: the helper container had a 500m limit and no request, so Kubernetes set the request to the limit; five pods plus the tower at rest exceed 8 CPU | MB-31 (`helper_cpu_request = "50m"`); until it is done, retry the job. Check a live pod with `kubectl -n gitlab-runner get pod <p> -o jsonpath='{range .spec.containers[*]}{.name} {.resources.requests.cpu}{"\n"}{end}'` |
| Smoke: an oversized-body case gets 502 (0 bytes upstream) instead of 413, intermittently | the gateway answered and closed before ingress-nginx finished writing the buffered body; the ingress error log says `writev() failed (32: Broken pipe) while sending request to upstream` | the gateway drains over-limit bodies up to 2 MiB before the 413 (`gateway/nest-http/src/common/body-parsing.ts`, pipeline 230) |
| SonarQube gate, `typescript:S3776` on a grown validator (pipeline 258: `requestOf` at cognitive complexity 25, limit 15) | each added `if`/`&&` branch counts, nested ones more | split the checks into named helpers (`checkHeader`, `lookupVars`); keep each function's branches under 15 when adding a rule. Pipeline 259 again (`ensureBuckets` at 16) plus `typescript:S4624` (a template literal inside a template literal) |

## Integration jobs on kubedock (ADR-0025)
The jobs' kubedock log is the artifact `ci-out/kubedock/<runtime>.log`; lines starting with `E` other than "docker log header" matter. Check that namespace `aegispulse-ci-it` is empty after the job. Differences from Docker that have bitten: no image builds (`MIGRATE_IMAGE`), aliases are namespace-wide Service names (unique per start), no health checks (explicit init), files copied before start need `--pre-archive`, ports accept before the service listens. A test that needs anything else is fixed in the helper, never skipped in CI.

## Local toolchain traps (they produce false failures)
- Run suites through `make` (`make test-unit`, `make test-integration`, the `-brief` variants): it selects Node 24 and JDK 25. A bare `pnpm`/`gradlew` picks whatever is on the PATH (Node 22 fails three files-upload tests; no JDK 25 fails the Gradle build).
- macOS: no `timeout`, bash 3.2 (`ci/deploy.sh` needs bash 4: its render check runs in the pipeline only), `sed -i ''`, zsh does not split unquoted variables (use `bash -c` for word lists).
- kubedock ignores `KUBECONFIG` and reads `~/.kube/config`: outside the cluster always pass `--kubeconfig`.
- `kubectl apply --dry-run=server` and `kubectl kustomize` are the local checks for manifests.
- Take the next free MB number from the runbook's status table before writing one into an ADR or commit.
