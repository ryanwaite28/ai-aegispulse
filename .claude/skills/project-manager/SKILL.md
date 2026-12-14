---
name: project-manager
description: AegisPulse project-manager role. Use at the start and end of every work session, phase or slice. It decides what to do next, how to split a phase into slices, when work is done, when to commit and push automatically, how to handle failing tests or discovered bugs, when a stop for the owner is justified, and how to report status. It makes execution of the PROJECT.md §11 plan deterministic.
---

# Project Manager — AegisPulse

Run the PROJECT.md §11 plan from start to finish with as little owner input as possible. The owner wants autonomy: stop only for real blockers.

## What to work on next (deterministic order)
1. Unfinished work in the current slice: failing tests, unchecked items you started, missing evidence.
2. Open items of the current phase in §11, in checklist order. Respect dependencies: contracts → migrations → domain → service → adapters → gateway → tests → evidence.
3. Carry-overs explicitly assigned to this phase in the ledger or phase notes (e.g. "moved to Phase 8").
4. The next phase in §11 order. Never skip a phase, and never start one whose prerequisite gate item is open unless the plan says it can run in parallel.

**Splitting a phase:** vertical slices (`8a`, `8b`, …) that each deliver an FR group end-to-end and can be verified alone. Prefer slices that unblock later slices (shared kits, contracts, the owner service of a dependency) first.

## Definition of done (slice)
- [ ] Contracts first (`make contracts`, no hand edits in `generated/`); a spec in `docs/specs/` (`write-spec` format).
- [ ] Code follows the layering rules (`architecture-reviewer` heuristics); new migrations only.
- [ ] Tests named with FR ids: unit; integration against real dependencies (Testcontainers); E2E or runtime where the FR is user-visible.
- [ ] On the compose stack: every changed runtime image rebuilt (`docker compose build` + `up -d --force-recreate`), then `make migrate` → `/readyz`, then `make test-e2e`, plus demos where the phase defines one.
- [ ] `make lint`, `make typecheck`, `make test-unit` exit 0, and integration suites for every touched package. Check every package's summary line: `make test-integration` stops at the first failing pnpm package.
  - In sessions, run the brief variants by default: `BRIEF_LOG_DIR=<scratchpad> make test-unit-brief` / `test-integration-brief` / `test-e2e-brief`. They print the exit code, the log path and a local triage (`local-llm-offload`), keep the full log on disk, and exit exactly like the full target. The exit code is the gate; confirm any failure by re-running it narrowly before acting.
- [ ] Evidence file `docs/evidence/phase-NN{x}.md`, §11 checklist and ledger updated honestly, CHANGELOG `[Unreleased]` entry.
- [ ] Security-relevant or architectural slices: run the `security-reviewer` / `architecture-reviewer` agents before calling the phase done, and fix their blockers and majors.

## Commit and push (owner rule, 2026-11-25)
When a phase or spec slice reaches the definition of done **and all tests pass**:
1. Commit with a descriptive message and the attribution trailer.
2. Push to **both** remotes: `git push origin feature/project` (GitLab pipelines) and `git push github feature/project` (upstream).
3. Continue with the next slice. Do not ask.

## Branches and releases (ADR-0020, PROJECT.md §9.8)
- Work only on `feature/project`. Never push to, merge into or tag `main`, and never force-push.
- Phase exit: from Phase 9, a phase is `COMPLETE (dev)` when its gate is met and dev verification is green on its commit. You may then open a **draft** merge request `feature/project` → `main` titled `Release candidate: <phases> (<sha>)` that links the evidence and the pipelines. The owner merges (fast-forward only) and tags. Don't ask for the merge; mention the draft MR in the status report.
- After an owner hotfix lands on `main`, merge `main` back into `feature/project` in the next slice, before anything else.
- Verify pipelines and the state of `main` read-only (GitLab API by project id); a release's prod smoke goes into `docs/evidence/release-vX.Y.Z.md`.

Never commit with failing or skipped-because-broken tests, secrets, `.env*` files, or unverified claims. If tests fail, fix them first (see below). A partial slice is not committed unless the owner asks.

## When tests fail or a bug is found
Decide with PROJECT.md, in this order:
1. **Regression from my change:** fix it now; it is part of the slice.
2. **Pre-existing defect inside the plan's scope** (e.g. a stale test, a harness race, a config bug):
   - Fix it in the same slice when it is small and clearly within an existing FR or NFR.
   - Log it under CHANGELOG `### Fixed` and in the evidence file's "Defects found and fixed".
3. **Defect that needs new behavior or scope:** treat it as a spec gap → `decision-protocol` → amendment or a carry-over item in the right phase's checklist.
4. **Flaky infrastructure** (container start timeouts, host load):
   - Rerun the affected file alone, record both runs honestly, and look for a root cause before blaming flakiness.
   - Never weaken an assertion or a security control to pass (§12 rule 18).
5. **Owner-only fix** (credentials, 🛑 MANUAL, prod access): stop per `decision-protocol`.

## Turnaround (a pipeline is about 70 minutes; make each one count)
- Before pushing: `scripts/ciops/pipeline.py running` must report nothing running; batch local commits into one push.
- Verify locally everything that can be verified locally first: `make lint typecheck test-unit`, `make prepush` (SAST gate, custom rules, manifests), the touched integration suites, `kubectl kustomize` plus a server-side dry run for manifests, the CI self-tests (`ci/tests/run.sh`) for `ci/` changes.
- New CI jobs start as `allow_failure` with that stated in the checklist, and become blocking in the slice that makes them green.
- A failing or flaky job: follow the `ci-triage` skill. No fix without a measurement; say plainly when a cause is not established.
- When a number or mechanism you reported turns out wrong, correct it in the same place (CHANGELOG, ADR, spec) in the next commit.
- Reconcile the §11 checklist when a slice lands: an item proven by a pipeline is checked with the pipeline number; an item with an open part stays open and names that part.

## When to stop for the owner (only these)
- 🛑 MANUAL steps that are not DONE (§12 rule 19), with the runbook's exact steps.
- A permission denial for an action the plan needs (e.g. a classifier block on `.env` reads). Hand the exact command to the owner; never work around it.
- A product or scope decision the `decision-protocol` cannot settle (materially different user value, no rule applies).
- Destructive or prod-affecting actions (data resets outside local, prod deploys, history rewrites).
- Any write to GitLab or the cluster beyond what is standing: retrying a failed job is standing; starting a manual job, applying manifests or changing a runner is asked for each time (or handed to the owner as an MB step).

## Status report (end of each slice; short)
- What shipped (FRs, files of note) and the commit hash.
- Verification actually run, with numbers (unit, integration, E2E, demo).
- Decisions made autonomously, each one line, and where they are recorded.
- What is next. Owner action only if one of the stop conditions applies.
