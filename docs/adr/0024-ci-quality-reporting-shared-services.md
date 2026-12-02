# ADR-0024 — CI quality reporting to the shared homelab services (SonarQube, DefectDojo, Allure)

- **Status:** Accepted
- **Date:** 2026-12-02
- **Deciders:** Ryan M. Waite
- **PROJECT.md sections affected:** §9.2 (jobs, pipeline secrets), §9.3 (MB-22), §11 Phase 10, Appendix A12
- **Related FR/NFR:** NFR-08 (supply chain), NFR-14 (quality gates), NFR-17 (DevOps); ADR-0007

## Context
The cluster now runs shared platform services:
- **SonarQube** Community Build 26.9, namespace `sonarqube`;
- **DefectDojo** 3.5, namespace `defectdojo`;
- **Allure** (allure-docker-service 2.44 and its UI), namespace `allure`.

The owner added CI credentials for them to Infisical (AegisPulse Dev):
- `SONARQUBE_TOKEN` and `DEFECTDOJO_API_KEY`, in `/sensitivity-scanner`;
- `ALLURE_SECURITY_*`, in `/testing`.

Appendix A12 had left SonarQube hosting open.

**Constraints:**
- **CI never reads the runtime secret store.** Infisical free edition has no folder-scoped grant. A CI machine identity would be a Viewer of the whole dev project, and so could read every dev runtime credential.
- **InfisicalSecret CRs sync whole folders into workload Secrets.** `/sensitivity-scanner` is synced into `aegispulse-sensitivity-scanner-secrets` in `aegispulse-dev`. CI credentials kept there would sit in an application namespace.
- **Cloudflare is the wrong path for CI uploads.** The public hostnames go through Cloudflare (100 MB body cap, bot rules on client UAs). The CI runner pods are in the same cluster.

## Decision
We will:
1. **Resolve Appendix A12: use the shared in-cluster SonarQube.** `sonarqube` runs in `ci/scan-sonar.sh` (stage `contract`, quality gate `wait=true`) as a blocking gate, once the coverage reports exist (slice 10g).
2. **Publish to DefectDojo (`report:defectdojo`).** Every security report of the pipeline is re-imported into product **AegisPulse**, engagement `CI <branch>`, one test per report:
   - Gitleaks;
   - Semgrep and KICS (GitLab SAST format);
   - Secret Detection;
   - Trivy, for the dependencies and for each image;
   - ZAP, once it exists.

   Re-import closes findings that disappear. Secret Detection reports are uploaded without source extracts, so a secret value never leaves CI.
3. **Publish unit and component test results to Allure (`report:allure`).** The suites emit JUnit XML (vitest, pytest, Gradle), so no new test dependencies are needed.
   - One execution per pipeline goes to Allure project `aegispulse` (clean, send, generate). The upload is serialized by a resource group.
   - The same XML feeds GitLab's own test report.
4. **DefectDojo and Allure are reporting, not gates** (`allow_failure`). The gates stay in the pipeline (`check:sast`, `scan:*`, SonarQube), so a reporting service outage never blocks delivery. Both jobs run even when a test or scan failed (`when: always`).
5. **Credentials and their store:**
   - CI credentials are **GitLab CI/CD variables**, protected and masked, named exactly like the Infisical keys: `SONARQUBE_TOKEN`, `DEFECTDOJO_API_KEY`, `ALLURE_SECURITY_USER`, `ALLURE_SECURITY_PASS`.
   - Infisical (AegisPulse Dev, folder `/ci`, which no InfisicalSecret syncs) stays the record. The owner keeps the two in step (MB-22).
   - Viewer credentials are for people, never for CI.
6. **Endpoints:** CI calls the services in-cluster:
   - `http://sonarqube-sonarqube.sonarqube.svc.cluster.local:9000`;
   - `http://defectdojo-django.defectdojo.svc.cluster.local`, with `Host: defectdojo.rmwhs.com` because Django allows only its public name;
   - `http://allure.allure.svc.cluster.local/allure-docker-service`.

   The URLs are overridable through variables (`SONAR_HOST_URL`, `DEFECTDOJO_URL`, `DEFECTDOJO_HOST`, `ALLURE_URL`). People use the public hostnames.

## Options considered
| Option | Pros | Cons |
|---|---|---|
| A. GitLab variables, Infisical `/ci` as record (chosen) | No CI access to runtime secrets; matches the §9.2 pipeline-secret model; masked in job logs | Two copies to keep in step (manual rotation step) |
| B. CI reads Infisical with its own machine identity | One copy | Free edition: identity reads the whole dev project, so CI could read all dev runtime credentials; a new long-lived credential in GitLab anyway |
| C. Leave the keys in `/sensitivity-scanner` | No owner work | Synced into an application namespace Secret, violates least privilege |
| D. DefectDojo/Allure as blocking gates | Single pane | Gate availability tied to a shared service; gates already exist in CI |

## Consequences
- **Positive:**
  - Findings get one triage and history view across pipelines (DefectDojo).
  - Test trends are visible to reviewers (Allure).
  - SonarQube hosting is settled without spending AegisPulse quota.
  - Nothing is uploaded through Cloudflare.
- **Negative / accepted risks:**
  - The shared services are platform-layer, so they are shared by dev and prod pipelines. That is acceptable, because they hold reports, not data.
  - The engagement is per branch, so `main` and `feature/project` histories are separate.
  - Allure allows one upload at a time.
- **Follow-up work:**
  - Slice 10g: SonarQube analysis with coverage (vitest v8, JaCoCo, pytest-cov) and the gate.
  - The ZAP report joins DefectDojo when `verify:dev:zap` lands.
  - Prod pipelines reuse the same variables.

## Verification
- **Unit tests:** `ci/lib/test_report_upload.py` (fake transport) covers:
  - call order;
  - unique result names;
  - the Host header;
  - per-report tests;
  - the guarantee that no secret value is uploaded;
  - exit codes 0/1/2.
- **Pipeline:** `report:defectdojo` and `report:allure` run green after MB-22, with the product, engagement and tests visible in DefectDojo and the execution visible in Allure.
