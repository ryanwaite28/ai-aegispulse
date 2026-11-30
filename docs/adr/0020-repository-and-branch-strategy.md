# ADR-0020 — Repository and branch strategy: `feature/project` builds and deploys to dev, `main` releases to prod

- **Status:** Accepted (supersedes the promotion trigger in ADR-0014)
- **Date:** 2026-11-30
- **Deciders:** Ryan M. Waite
- **PROJECT.md sections affected:** §4.x environment table, §9.1, §9.2, §9.3 step 8 (MB-12), §9.6, new §9.8, §11.0 (status vocabulary, gate items 1 and 8), §11 Phase 10 checklist; `CLAUDE.md` deployment rule
- **Related:** ADR-0014 (dev/prod environments), ADR-0007 (supply chain)

## Context
The owner set a rule on 2026-11-30: `feature/project` carries the full build-out (implementation, deployment, testing, monitoring), and `main` receives only working, tested states of the system, merged when the owner decides.

ADR-0014 made every `main` commit auto-deploy to dev, with `main` → prod by manual promotion or a `v*` tag. Under the owner's rule `main` moves rarely, so dev would sit idle during the build-out, and the work that most needs dev (Phases 9–20: deployment, DAST, chaos, load, monitoring) would have nowhere to run.

There are two remotes:
- GitLab `origin`, which runs CI/CD, the registry and the deploys;
- GitHub `github`, an upstream mirror for visibility with no CI or deploys.

A single agent does almost all commits, and the owner reviews releases.

## Decision
1. **`feature/project` is the integration line and the dev line.**
   - Every slice is committed there and pushed to both remotes.
   - Its pipeline runs the full gate set: lint, test, contract, build, scan.
   - From Phase 10 it signs and **auto-deploys to dev**, then runs dev verification (smoke, active ZAP, NetworkPolicy and cross-environment isolation).
   - Dev therefore always runs the head of `feature/project` (a dev deploy also wakes a sleeping dev).
2. **`main` is the release line and the only source of prod.** It changes only by a **fast-forward** merge request from `feature/project`. The fast-forward keeps the commit SHA, so the image digests that dev verified are exactly the digests that prod receives (no rebuild, ADR-0007). A `main` pipeline builds nothing new. It runs the release checks, then the protected manual `deploy:prod` and prod smoke. A `vX.Y.Z` tag on `main` creates the release and deploys the same digests.
3. **Release candidates are agent-proposed and owner-merged.**
   - When a phase reaches COMPLETE (from Phase 9: dev-verified), the agent may open a **draft** merge request `feature/project` → `main` titled `Release candidate: <phases> (<sha>)`. It links the evidence, the dev verification and the pipeline.
   - The agent never merges to `main`, never pushes to it and never tags it.
   - The owner decides when to merge, fast-forward only, and when to tag.
4. **Hotfixes.**
   - A prod defect is fixed on `hotfix/<id>` branched from `main`, verified in dev by deploying that branch's pipeline, and merged by the owner with a merge request to `main`.
   - The agent then merges `main` back into `feature/project` in the next slice.
   - Before the first release (no prod yet) there are no hotfix branches.
5. **Optional short-lived branches** (`spike/<topic>`) off `feature/project` hold experiments that would block the line. They merge back by merge request with a green pipeline, never directly to `main`.
6. **Protection (MB-12):**
   - `main`: protected; merges by merge request only, fast-forward only, pipeline must succeed, owner approval required; no direct pushes.
   - `feature/project`: protected against force-push and deletion; maintainers (owner and agent) may push.
   - `v*` tags: protected.
   - The GitHub mirror receives the same branches and is never a deploy source.

## Options considered
| Option | Pros | Cons |
|---|---|---|
| A (chosen): `feature/project` → dev, fast-forward `main` → prod | Matches the owner rule; dev stays current during the build-out; prod gets exactly the dev-verified digests; the owner keeps full control of releases | Dev reflects unreleased work, so the dev and prod versions differ between releases (intended); needs fast-forward-only discipline on `main` |
| B: ADR-0014 as written (`main` → dev) | No change | Dev idle while `main` is frozen; the build-out phases cannot deploy anywhere; contradicts the owner rule |
| C: GitFlow (`develop`, `release/*`, `main`) | Familiar | More branches and merges for one agent and one owner; release branches add nothing on a single integration line |
| D: trunk-based on `main` with feature flags | Simplest history | `main` would carry unverified work, which contradicts the owner rule |

## Consequences
- Positive:
  - Phases 9–20 can deploy and verify continuously in dev.
  - `main` is always a working, tested, released state.
  - Prod receives only digests that dev verified.
- Negative / accepted risks:
  - Several completed phases can accumulate between releases, so a release's prod smoke covers all of them at once (gate item 8 is reinterpreted, below).
  - A fast-forward fails if `main` gained a hotfix the line lacks. The rule that `main` is merged back first prevents this.
- Gate and status changes (§11.0):
  - Gate item 8 now means "dev verification green on the phase's `feature/project` commit". The prod promotion and prod smoke are verified at the next release and recorded in its release evidence (`docs/evidence/release-vX.Y.Z.md`).
  - Before that release, a phase reaches `COMPLETE (dev)`. `RUNTIME-VERIFIED` keeps its full meaning (compose, dev and prod) and is reached at the release.
- Follow-up work (with phase):
  - Phase 10: workflow rules for `deploy-dev` on `feature/project` and `deploy-prod` on `main` and tags; `main` pipeline reuses digests (no rebuild).
  - MB-12: protections as above.
  - Phase 9 bootstrap deploys (before the pipeline exists) use the bootstrap scripts against dev only.

## Verification
- `.gitlab-ci.yml` rules: `deploy-dev` only for `feature/project` (and `hotfix/*`), `deploy-prod` only for `main` and `v*` tags, and `main` never runs `build`. A CI guardrail check asserts this.
- A GitLab setting check: `main` merge method is fast-forward, and `main`, `feature/project` and `v*` are protected.
- Release evidence: the digest set deployed to prod equals the one dev verified for that SHA (`deploy/releases/{env}/{sha}.json`).
