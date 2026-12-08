# Phase 10 (slices 10f, 10g, dev verification, rollback drill) — Interim Evidence

| | |
|---|---|
| Commit SHA | `c10e329` (pipeline 165, green on the first run, no retry) |
| Date (UTC) | 2026-12-07 16:36 |
| Environment(s) | dev (homelab k3s, namespace `aegispulse-dev`) |
| Pipelines | 154–162 (failing dev verification, causes below), 163 (first green without a retry), 164 (smoke failed on two transaction tests), 165 (green; rollback drill run on it) |
| Verified by | agent (GitLab API, read-only cluster checks, live captures during the smoke stage) + owner (decisions: retry of failed jobs, ADR-0015 addendum, start of the drill) |
| Resulting status | Phase 10 IN PROGRESS. Sign → deploy-dev → verify-dev and the rollback drill are RUNTIME-VERIFIED on dev. Prod promotion, `verify:prod:*`, the `main` pipeline and the open items below are not done. |

Earlier slices (10a, 10b, 10c, 10d) are in [phase-10abd.md](phase-10abd.md).

## What pipeline 165 proved

| Stage | Job | Result |
|---|---|---|
| lint / test / contract | `lint:node`, `test:node`, `check:guardrails`, `check:deploy-render` | success |
| scan | `gitleaks`, `secret_detection`, `semgrep-sast`, `kics-iac-sast`, `check:sast`, 15 × `scan:images`, `sonarqube` | success |
| sign | `sign:images` | success |
| deploy-dev | `deploy:dev` | success |
| verify-dev | `verify:dev:smoke`, `verify:dev:netpol`, `verify:dev:zap` | success |
| verify-dev (manual) | `drill:dev:rollback` | success |

## Commands & output

```text
--- sign:images
infisical: COSIGN_PRIVATE_KEY from /ci
sign: 15 image digest(s) signed
--- deploy:dev
infisical: COSIGN_PUBLIC_KEY from /ci
deploy: 15 image signatures verified
deploy: previous release found (rollback target)
deploy: 18 InfisicalSecrets synced
deploy: data stores ready
deploy: job aegispulse-mongo-rs-init complete
deploy: job aegispulse-topology complete
deploy: job aegispulse-migrate-postgres complete
deploy: job aegispulse-migrate-mongo complete
deploy: job aegispulse-buckets complete
deploy: job aegispulse-registry-bootstrap complete
--- verify:dev:netpol
$ ./ci/netpol-test.sh dev
control  control/kube-dns:53 connected
info     platform/rabbitmq:5672 connected (platform service; access is credential-gated, not network-gated)
probe    ran on node optiplex
netpol [dev]: PASS: 18 forbidden connection(s) refused, positive control connected
--- verify:dev:smoke
$ ./ci/smoke.sh dev
smoke [dev]: E2E + security suites against https://aegispulse-api.rmwhs-dev.space
 Test Files  11 passed (11)
      Tests  367 passed (367)
--- verify:dev:zap
$ ./ci/scan-zap.sh dev
zap [dev]: passive baseline of https://aegispulse.rmwhs-dev.space
zap [dev]: authenticated API scan of https://aegispulse-api.rmwhs-dev.space (OpenAPI, active, max 12 min, max 16 requests/s)
defectdojo: 2/2 report(s) imported into AegisPulse / CI feature/project
zap: alerts by risk: Info 11, Low 12, Medium 2
--- check:sast
sast-gate: 3 report(s), 528 finding(s), 0 blocking
--- sonarqube
sonar: coverage reports: node 9, java 0, python 0 (a runtime whose tests did not run in this pipeline has none)
QUALITY GATE STATUS: PASSED
```

### Rollback drill (`drill:dev:rollback`, job 2492, 2026-12-07 16:34 UTC)

```text
$ ./ci/rollback-drill.sh dev
drill [dev]: ca548dad <- c10e3299; images that differ: events files gateway ingestion orchestrator scheduler-trigger tools
config-hash: aegispulse-env-config 7b9bc703aaeb0a69 stamped on Deployments
rollback [dev]: release ca548dad restored
drill [dev]: rollback to previous OK in 79 s (all Deployments Ready, images match)
config-hash: aegispulse-env-config 7b9bc703aaeb0a69 stamped on Deployments
rollback [dev]: release c10e3299 restored
drill [dev]: roll forward to current OK in 44 s (all Deployments Ready, images match)
drill [dev]: PASS
```

- The rollback target was `ca548da` (pipeline 163), not `c103667` (pipeline 164). `deploy.sh` reads the previous release from the artifacts of the last **successful pipeline** of the branch, and pipeline 164 failed its smoke stage. So a rollback returns to the last release that passed verification.
- After the drill: 12 stateless Deployments Running and Ready, the four data stores unchanged with 0 restarts (checked with `kubectl get pods -n aegispulse-dev -o wide`).

## Defects found and fixed (pipelines 154–165)

| # | Symptom | Cause (evidence) | Fix | Verified |
|---|---|---|---|---|
| 1 | ZAP High "SQL Injection" (rule 40018) on a different set of endpoints in every run | The API ingress allows 20 requests/s per client IP and answers an HTML 503 above that. Ingress log, pipeline 159: 3,987 of about 9,800 scan requests refused. | The scan is held to 16 requests/s (`ci/scan-zap.sh`). The ingress limit is unchanged. | Pipelines 162–165: no High alert |
| 2 | Smoke tests timed out at 60 s | Each test file built its test world (about 21 Argon2id operations, close to a minute on dev) inside its first test | The world is built in a setup hook (`tests/e2e/support/setup.ts`) | Pipelines 162–165 |
| 3 | Smoke 503s after a deploy | A freshly started service fetched its first SERVICE token on the first request, with a 3 s timeout, while the registry was hashing | 15 s issuance timeout and a warm-up at start (`registryAccess` in the TS kit) | Pipelines 162–165 |
| 4 | 503s during token renewal (FR-TEN-07) | Every caller waited for a new SERVICE token near expiry | Renewal in the background, 180 s before expiry | Pipelines 158–165 |
| 5 | The 200 MiB upload test failed after a deploy (FR-FILE-13), pipelines 157, 158, 159, 162 | While the file was validated the files pod ran at its 500m CPU limit for about 27 s. Capture, pipeline 163: `/livez` 0.5–1.4 s, status polls 1.0–3.0 s (one 3.011 s against the gateway's 3 s timeout). | The validation pass rests for as much CPU time as the process has just used (`services/files/src/domain/pacing.ts`) | Capture, pipeline 164: `/livez` at most 0.34 s, slowest poll 0.35 s, validation 60 s (was 55 s). Pipeline 165 smoke green. |
| 6 | Transaction intake test failed (FR-TXN-01), pipeline 164 | The test required an unscored transaction right after submitting it; the saga had already scored it | The test accepts `ACCEPTED` or `SCORED` | Pipeline 165 |
| 7 | SonarQube gate failed on duplication, pipelines 160 and 161 | The same registry-client block in four `main.ts` files | The kit builds the client and its token provider | Pipelines 162–165 |

Two earlier diagnoses were wrong or incomplete and are recorded as such in the CHANGELOG: token renewal as the main cause of the 503s (pipeline 158 still failed), and gateway readiness probes (pipeline 159 got worse).

## Dev placement (ADR-0015 addendum, 2026-12-07)

- All 12 stateless Deployments run on `optiplex-tower`; ClamAV, CronJobs and one-off Jobs stay on `optiplex`. Owner decision: leave them there for now.
- During pipeline 165's smoke stage: `optiplex-tower` 16–22% CPU, `optiplex` 45–61%. Smoke took about 10 minutes (about 15 before).
- Liveness latency during that smoke stage (one sample per second, 390 samples): gateway at most 0.22 s, ingestion at most 0.16 s, registry at most 1.7 s.

## Known gaps / follow-ups

- **Not explained:** what in the files validation pass costs about 13 CPU-seconds per 200 MiB on dev. Local reproductions of the loop and of the S3 client need under one second. The pacing fix removes the effect on the API, not the cost.
- **Not explained:** one `503 DEPENDENCY_UNAVAILABLE` on a transaction submit in pipeline 164, while the registry was missing its probes on the busy worker node. It did not recur in pipeline 165 after the placement change; one green run does not prove it is gone.
- **Registry on dev:** it runs at its 1 CPU limit while hashing (Argon2id, about 2.5 s per operation); `/livez` took up to 1.7 s. A sizing decision for the owner.
- **SonarQube baseline:** `sonar.projectVersion` is the commit, so "new code" is one push and a failed gate is forgotten by the next push. Needs its own slice; a cumulative baseline will also enforce the 80% new-code coverage condition.
- **Network-policy probe:** it runs on `optiplex`, and the dev runtimes are now on `optiplex-tower`. The probe therefore tests enforcement across nodes, not from a pod on the runtimes' own node.
- **Gateway reads are single-attempt:** no gateway call to a service is marked idempotent, so one slow answer becomes a user-visible error. Not changed; a cross-cutting decision.
- **`verify:dev:*` run one at a time** (`resource_group: dev`), about 31 minutes in total.
- **Not done in Phase 10:** prod promotion and `verify:prod:*`; a green `main` pipeline; protected branches and MR rules; third-party image mirroring; the CI tools image; console security headers (Phase 19); MB-17.
- **Not run locally:** the E2E suite on the compose stack for the smoke-hook and test changes (the stack was down); they were verified on dev only.

## Pipelines 172 and 173 (2026-12-08): promotion path, guardrail, custom SAST, SBOM attestation, runner cache

Commits `2835194` (172) and `5f4806b` (173) on `feature/project`. Read with `scripts/ciops/pipeline.py`; nothing retried.

| What | Pipeline | Result (from the job logs) |
|---|---|---|
| Pipeline-rule guardrail (`check:guardrails`) | 172, 173 | `pipeline-rules: 11 kinds of pipeline checked, no violation`; self-tests `91 passed, 0 failed` (the signing and prod-smoke cases ran with a real cosign) |
| GitLab dry run of the pushed configuration for `main` (lint endpoint, read-only) | after 172's push | `valid: true`, 28 jobs, among them `deploy:prod`, `verify:prod:smoke`, `verify:prod:zap`, `verify:prod:rollback`, `plan:images`; no build, sign or dev job. Before the fix: `valid: false` (`'test:integration:node' job needs 'plan:images' job, but 'plan:images' does not exist in the pipeline`) |
| Project SAST rules (`sast:custom`) | 172, 173 | success (rule tests 8 of 8, scan without finding) |
| Runner cache, MB-26 (`scan:images`, 15 jobs) | 172 | all 15 success; `Successfully extracted cache`; `digest unchanged and passed within 1440 min: report and SBOM reused` |
| SBOM attestation (`sign:images`) | 172 | `sign: 15 image digest(s) carry a signature (6 new); SBOM attestations: 15 new, 0 already present` |
| Node integration suites on the cluster | 172 | success, 1982 s: 17 test files, 135 tests (contracts 5, migrations 33, platform kit 28, events 32, files 21, ingestion 16) |
| Deploy and dev verification | 173 | `deploy:dev`, `verify:dev:smoke`, `verify:dev:netpol`, `verify:dev:zap` success |
| Promotion record (`record:dev:release`, ADR-0026) | 173 | `release-record: 5f4806b4: 15 images, verified by jobs {'smoke': '2845', 'netpol': '2846', 'zap': '2847'}` then `release-record [dev]: 5f4806b4 recorded and signed; read back and verified` |

Failures in these two pipelines:
- **172, SonarQube gate:** one new issue (`python:S5843`, a token pattern in `ci/lib/pipeline_rules.py`). Fixed in `5f4806b`; 173's gate passed. Because of it 172 did not deploy.
- **172, `test:integration:python` (allowed to fail):** events in `aegispulse-ci-it` show `FailedScheduling ... Insufficient cpu` on the worker node while the three integration jobs ran together. Pod requests lowered from 250m to 100m. 173 ran only the Python suite (path rules), which passed, so the three jobs together are **not yet proven**.

Not proven by these pipelines:
- The prod jobs against prod. The prod namespace is empty; they first run at the release.
- `cosign verify-attestation` on a dev digest from outside the signing job (the job only reports that it attested).
- SonarQube coverage as a stable number: 82.6% overall in 172 with all three runtimes reporting. 173 ran no Node tests and took its kept Node coverage from the last successful pipeline (171, before the Node integration suites passed), so its analysis shows Node at 39.9%. The carry-over depends on the last successful pipeline, which is a weakness to fix before a coverage gate is enforced.
