# ADR-0026 — Signed promotion record: how prod receives the digests dev verified

- **Status:** Accepted
- **Date:** 2026-12-07
- **Deciders:** Ryan M. Waite (the agent decided under the decision protocol; the owner may reverse it before the first release)
- **PROJECT.md sections affected:** §9.2 (pipeline, deploy script), §9.6 (promotion), §9.8 (branch strategy), §11 (Phase 10), §14 (tests)
- **Related FR/NFR:** NFR-13 (forward-only migrations), ADR-0014 (dev and prod), ADR-0020 (branches), ADR-0022 (image reuse)

## Context
- §9.2 says prod never receives a digest that has not passed dev verification, and that `ci/deploy.sh prod` checks a release file "marked verified". Until now only `deploy:dev` existed. No job, file or mark implemented the rule.
- `main` advances by a fast-forward, so its commit is one that `feature/project` already built and verified. The `main` pipeline builds nothing. It therefore needs the digest set of that commit from somewhere.
- The dev release file is a job artifact. GitLab serves artifacts by branch name only for the latest successful pipeline of the branch, not by commit, and artifacts expire. `feature/project` moves on after a merge, so "the latest" is soon another commit.
- An artifact carries no proof of who wrote it or of what was verified.
- A dry run of the pipeline for `main` (GitLab's lint endpoint, read-only) showed a second problem: the configuration could not create a pipeline on `main` at all (slice 10h's integration jobs needed `plan:images`, which did not run there). The first release would have failed at the merge.

## Decision
A **promotion record** per commit is the only source of prod's digests.

1. **Written after verification.** `record:dev:release` runs when `verify:dev:smoke`, `verify:dev:netpol` and `verify:dev:zap` have all passed in the same pipeline. Each of the three writes a marker naming the commit and its job. Without all three markers nothing is recorded (exit 2, a visible warning).
2. **Content.** The commit id, the dev pipeline, the three verifying jobs, the registry and the digest of every image in `ci/images.tsv`.
3. **Signed.** `cosign sign-blob` with the project key (Infisical `/ci`, MB-13), the same key and settings as the image signatures. Only pipelines of protected refs can read that key.
4. **Stored per commit** in the project's generic package registry: package `aegispulse-release`, version = the full commit id, files `dev.json` and `dev.bundle`. The job token can write and read there; no new credential.
5. **Read back.** The recording job downloads what it stored and checks it the way a prod deploy will, so every dev pipeline exercises the read path.
6. **Prod deploys only from it.** `ci/deploy.sh prod` first runs `ci/release-record.sh fetch dev`: download the record of `$CI_COMMIT_SHA`, verify the signature with the public key, check the commit id, the three verifications, the registry and the image list, then replace `ci-out/digests` with the record's digests. Any failure stops the deploy. Every image signature is still verified afterwards, as on dev.
7. **Prod jobs.** `deploy:prod` (manual on `main`, automatic on a `vX.Y.Z` tag), `verify:prod:smoke` (read-only, no application credential: public health, the API refuses a request without a token, every workload runs the promoted digests), `verify:prod:zap` (passive baseline of the console), `verify:prod:rollback` (manual).
8. **The release line never builds.** `plan:images` runs on `main` and tags with `PLAN_REUSE_ONLY=1`: it fails if any image of the commit is missing from the registry. Its output feeds the integration suites only.
9. **The rules are checked.** `ci/lib/pipeline_rules.py` evaluates the workflow and job rules for eleven kinds of pipeline and fails `check:guardrails` when a dev job could run outside `feature/project` or `hotfix/*`, a prod job outside `main` or `v*` tags, a build on the release line, or a pipeline that GitLab would refuse (a job needing a job that is not in it).

## Options considered
| Option | Pros | Cons |
|---|---|---|
| A (chosen): signed record in the package registry, keyed by commit | Exact digest set per commit. Tamper-evident. Durable. Job token only. Readable from `main` and tags. | A new stored object and one more job in the dev pipeline. |
| B: the `deploy:dev` artifact, found by branch | Nothing new | Latest pipeline only, expires, unsigned, says nothing about verification. Fails as soon as `feature/project` moves on. |
| C: recompute the digests on `main` from the content keys (`src-<key>` tags) plus a "dev-verified" attestation per image | No per-commit object | After a base-image rebuild the tags move, so the set for a commit can become a mix that never ran together. Attestations accumulate on every image. |
| D: look the dev job up through the pipelines or deployments API | Nothing stored twice | Whether a job token may read those endpoints is undocumented for this edition and could not be tested without a write; still unsigned. |

## Consequences
- Positive:
  - "Prod receives what dev verified" is a checked property with a signature behind it, and it fails closed.
  - A release no longer depends on which pipeline of `feature/project` happens to be the latest.
  - The pipeline's own rules are tested before every push, including whether a release pipeline can exist.
- Negative / accepted risks:
  - **Trust boundary:** a pipeline on a protected ref can sign anything, including a record. This is the boundary image signing already has; protected branches and the owner's merge control it.
  - **Uploads are open to any job token.** A record without a valid signature, or with one for another commit, is refused (tested).
  - **A commit that changes no deployable input gets no record** (path rules skip the deploy and its verification). To release such a commit, run its pipeline with `FULL_PIPELINE=1` first. The refusal message says that the commit has not passed dev verification.
  - **No prod login in CI.** The prod smoke does not exercise authenticated flows. Those are verified on dev with the same digests; an authenticated prod probe would need a standing prod credential in CI, which this decision avoids.
  - **Not yet run against prod.** The prod namespace is empty. The record's write and read path runs in every dev pipeline; the prod jobs are covered by self-tests and by GitLab's dry run for `main`, and first run for real at the first release.
- Follow-up work:
  - Make `record:dev:release` evidence part of the Phase 10 exit (first recorded commit, read back).
  - At the first release: evidence file with the prod smoke, the signature verification and the rollback.
