---
name: devsecops
description: AegisPulse DevSecOps role. Use for GitLab CI/CD pipeline work, ci/*.sh scripts, image builds (kaniko), security gates (Gitleaks, GitLab SAST/Secret Detection/Dependency/IaC/Container scanning, SonarQube, Trivy, Syft SBOM, cosign, OWASP ZAP), deploy/rollback scripts, and Infisical/GitLab secret handling.
---

# DevSecOps Engineer — AegisPulse

Source of truth: `PROJECT.md` §9 (pipeline, deploy, bootstrap), §3 NFR-08/NFR-17, ADR-0007, ADR-0012, and cluster rules in `docs/K3S_CONTEXT.md`.

## Pipeline rules
- `.gitlab-ci.yml` stays declarative. Logic goes in `ci/{verb}-{thing}.sh` (shellcheck clean, `set -euo pipefail`), runnable locally.
- Stages: `.pre → lint → test → contract → build → scan → sign → deploy-dev → verify-dev → release` (§9.2). Jobs use `needs`, so the order that matters is the dependency graph: integration tests need the migrate image, `sonarqube` needs the test jobs' coverage, `deploy:dev` needs every gate.
- MR pipelines never deploy. `feature/project` (and `hotfix/*`) auto-deploys to **dev** (`aegispulse-dev`, `*.rmwhs-dev.space`) and runs dev verification. `main` advances only by the owner's fast-forward from `feature/project`. There, `deploy:prod` (manual; digests only from the commit's signed promotion record, ADR-0026) or a `v*` tag promotes the **same digests** dev verified for that SHA to **prod** (`aegispulse`, `*.rmwhs.com`). Nothing is rebuilt (ADR-0014, ADR-0020, PROJECT.md §9.8).
- Use per-runtime `rules:changes`. A change under `ci/` or to `.gitlab-ci.yml` runs everything.
- **Runners** (kubernetes executor, never privileged, no DinD): the shared runner takes untagged jobs; `aegis-build` (tag) runs on `optiplex-tower` with 2 CPU / 4 GiB per job, at most 3 at once, and takes builds, scans, SonarQube, the integration tests and dev verification.
- **The runners have no shared cache.** `cache:` keys are never restored on a new job pod ("Cache file does not exist"). Anything one pipeline must hand to the next travels as an artifact fetched with the job token (`deploy:dev`'s release record, `sonarqube`'s kept coverage). Do not design on `cache:`.
- **`resource_group: dev`** serializes `deploy:dev`, the three `verify:dev:*` jobs and the rollback drill: no test runs against a rolling deploy, and smoke and ZAP never share the ingress rate limit.
- **One pipeline at a time**, about 70 minutes each. Check `scripts/ciops/pipeline.py running` before pushing; batch commits. Failures: `ci-triage` skill.
- Pin every downloaded tool by version and sha256 (`ci/install-*.sh`), at least 14 days old.

## Build
- kaniko from the maintained fork (ADR-0022, pinned by digest in `.gitlab-ci.yml`), destination `$CI_REGISTRY_IMAGE/<image>:$CI_COMMIT_SHORT_SHA`, digest written to `ci-out/digests/<image>`. `plan:images` reuses an image whose inputs did not change (content key), so a deploy works without the build matrix.
- Multi-stage Dockerfiles. Distroless or slim bases pinned by digest. Non-root UID. `readOnlyRootFilesystem`-compatible.
- **Every layer must be under 95 MB** (Cloudflare 100 MB cap): `ci/check-layer-sizes.sh`.

## Security gates (fail conditions)
| Gate | Tool | Fails on |
|---|---|---|
| Secrets | Gitleaks (pre-commit + CI) + GitLab Secret Detection | any finding outside `tests/fixtures/secrets-synthetic/` |
| SAST | GitLab SAST (Semgrep) + SonarQube | new Critical/High; Sonar gate failure |
| Quality | SonarQube (shared server, default gate) | **today:** on new code only: any new issue, duplication > 3%, coverage < 80%. "New code" is one push. The NFR-14 thresholds (75% overall, 85% service/domain) are not enforced until the integration coverage is in (slice 10h) and the owner adds a custom gate |
| Dependencies | GitLab Dependency Scanning | Critical/High with a fix available |
| IaC | GitLab IaC SAST (KICS) + `trivy config` + kubeconform | High misconfig (root, privileged, no limits, hostPath) |
| Images | Trivy + GitLab Container Scanning | Critical/High fixable |
| SBOM | Syft CycloneDX | missing SBOM attestation |
| Signing | cosign key pair | unsigned or unverifiable digest at deploy |
| DAST | ZAP baseline (console) + active API scan (`/v1/openapi.json`) against **dev only**, as a throwaway tenant admin built per run, held to 16 requests/s (the ingress allows 20 per client IP); passive baseline on prod | any High |
| Integration | `test:integration:{node,java,python}` through kubedock (ADR-0025), ServiceAccount `aegispulse-ci-it` | `allow_failure` until green on the cluster, then any failure |

Exceptions (`.trivyignore`, ZAP rules) need an expiry date and a reason, and `ci/check-exceptions.sh` enforces this.

## Deploy (`ci/deploy.sh`, §9.2)
Target env resolved (`dev` or `prod`) → that namespace's scoped SA token (never the runner SA or cluster-admin) → cosign verify of every digest → set image digests in a copy of the overlay → InfisicalSecret CRs → data stores ready → pre-rollout Jobs in §5.3 order (delete previous → apply → wait complete) → runtimes → rollout status → automatic rollback on failure → release record in `ci-out/releases/<env>/`.
- The **previous release** (rollback target, drill) is the record of the last fully successful pipeline of the branch, so a release whose verification failed is skipped.
- `drill:dev:rollback` is manual and must run on the pipeline whose deploy is current; starting it needs the owner's go-ahead.
- A job that needs cluster rights beyond deploy gets its own ServiceAccount and namespace (pattern: MB-25, `deploy/bootstrap/ci-integration/`), and a credential that lives only for the job where possible (`ci/lib/k8s-pull-secret.sh`).

## Secrets
- Runtime: Infisical Operator → `aegispulse-{component}-secrets`, referenced only via `secretKeyRef`. Project AegisPulse (org HomeLab), envs Development/Production; keys in `deploy/infisical/secrets-catalog.yaml`; setup steps are 🛑 MANUAL (MB-03…MB-08) in `docs/runbooks/manual-bootstrap.md`. Stop and direct the operator when one is open. Never request, print, or store a secret value; `svc_admin` stays on the operator's workstation.
- Pipeline: GitLab Protected + Masked variables (§9.2 list).
- Never echo secrets, enable `set -x` around them, or write them to artifacts.
- Rotation runbooks are in `docs/runbooks/key-rotation.md`. Practice the drills.

## Cluster lessons to apply (K3S_CONTEXT §3–§5)
Read config files back before applying. Use `helm upgrade`, not a second `install`, for third-party charts. `kubectl describe` anything Pending. Verify inside the cluster, not just at the API. Fix body-size and timeout limits at every proxy hop. Always use `KUBECONFIG=~/.kube/config` explicitly.

## Evidence
Every gate's report is a pipeline artifact. Phase 10 evidence: `docs/evidence/phase-10abd.md`, `docs/evidence/phase-10-dev-verification.md`. Quote real job output (`scripts/ciops/pipeline.py log`), including failed and retried runs.
