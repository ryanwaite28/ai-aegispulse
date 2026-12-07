# ADR-0007 — Supply chain and DevSecOps gates on self-hosted GitLab

- **Status:** Accepted
- **Date:** 2026-11-22
- **PROJECT.md sections affected:** §9.2, §9.4, §3 NFR-08/NFR-17
- **Related:** source §6.1

## Context
The source requires Gitleaks, SonarQube, Trivy, and OWASP ZAP. The cluster standard prefers GitLab-native analyzers, kaniko (no privileged builds), and pushes registry traffic through Cloudflare, which has a 100 MB body cap. Public Sigstore keyless signing doesn't trust a self-hosted GitLab OIDC issuer.

## Decision
- Gitleaks runs as a pre-commit hook and a CI job, alongside GitLab Secret Detection, SAST, Dependency Scanning, IaC SAST, and Container Scanning.
- The SonarQube quality gate is required. Hosting is an open decision (in-cluster Community Build or SonarCloud) to be settled before Phase 10.
- Trivy covers images and config. Syft generates CycloneDX SBOMs.
- **cosign uses a key pair.** The private key lives in a protected GitLab variable and the public key is committed. `ci/deploy.sh` verifies every digest before applying.
- Images are tagged with the short SHA and deployed by digest. Every layer must be under 95 MB.
- ZAP runs a baseline scan of the console and an active API scan of `/v1/openapi.json` after the **dev** deploy and fails on High findings. Prod gets only a passive baseline after promotion (ADR-0014).

## Consequences
- DAST runs after deploy, not before, because there is a single environment. A manual rollback job is provided.
- The kaniko upstream is archived, so we reevaluate in Phase 10. Outcome: kaniko from the maintained fork `osscontainertools/kaniko` ([ADR-0022](0022-ci-image-builds-kaniko.md), 2026-12-01; buildah was tried and rejected).

## Addendum 2026-12-02: GitLab CE analyzers (Phase 10)
**Context:** the instance is GitLab CE 19.5.5 (Free). The template jobs show this:
- SAST (Semgrep), IaC SAST (KICS) and Secret Detection run on Free.
- Dependency Scanning jobs require `$GITLAB_FEATURES =~ dependency_scanning` (Ultimate), so they never run.
- The analyzer templates are `allow_failure`, so they never fail on findings.

**Decision:**
- **Analyzers:** include the three templates. Override their jobs to:
  - pin the images by digest (versions at least 14 days old);
  - apply path rules;
  - keep uniquely named report copies.
- **`check:sast` (`ci/check-sast-reports.sh`) is the blocking gate.** It fails on:
  - Critical or High findings;
  - a Secret Detection finding of any severity;
  - a missing report or a failed scan.

  Exceptions go in `.sast-exceptions` (same format and expiry rule as `.trivyignore`). Secrets can never be excepted.
- **`scan:deps` (Trivy on `pnpm-lock.yaml` and `uv.lock`, fixable CRITICAL/HIGH) replaces Dependency Scanning.**
  - Java has no Gradle lockfile; its JARs are covered by the image scan.
  - The Container Scanning template is the same Trivy engine as `scan:images`, which already scans every deployed digest, so it is not included.
- **`deploy:dev` needs every gate** (lint, test, contract, SAST, dependency and image scans) as optional needs. With `needs`, a job does not wait for earlier stages, so before this change a failing test did not stop the dev deploy.

**Secret Detection scope (2026-12-06):** GitLab Secret Detection scans only the commits each pipeline introduces: the MR diff, else the push range, else the head commit. Without the scope it re-reported a fake fixture from commit `30c7927`, which was already removed from the tree. A finding like that can't be fixed in code, and history rewrites are not allowed, so it would block every pipeline. Full-history secret scanning remains the `gitleaks` job (every pipeline, reviewed `.gitleaks.toml`). Secrets are still never excepted.

**Consequence:** Ultimate-only views (MR security widget, vulnerability report) are not available. The JSON reports are kept as 90-day artifacts and are the evidence.

## Verification
Phase 10 evidence: report artifacts for every gate, a cosign verify log, and a rollback drill.
