# ADR-0012 — Runtime secrets via Infisical Operator; pipeline secrets via GitLab variables

- **Status:** Accepted (amended 2026-11-23: real Infisical layout, no `local` environment, identity model, manual bootstrap)
- **Date:** 2026-11-22
- **PROJECT.md sections affected:** §3 NFR-08, §5.3, §9.2, §9.3, §10.4
- **Related:** source §6.2; K3S_CONTEXT §3.4, §5

## Context
The source specifies Infisical, which is already self-hosted on the cluster. The cluster guide separates pipeline secrets (GitLab variables) from runtime secrets (Kubernetes Secrets).

## Decision
- Runtime: an Infisical project `aegispulse` (envs `local`, `dev`, `prod`, one operator machine identity per cluster environment; ADR-0014). The Infisical Kubernetes Operator syncs per-component Secrets, and Deployments reference them with `secretKeyRef` only. The CI deployer cannot read Secrets.
- Pipeline: GitLab Protected + Masked variables (deploy token, cosign key, Sonar token, DAST credentials).
- Local: `infisical export --env=local` writes `.env`, which is gitignored and blocked from AI edits by a hook.
- Dual-key rotation is supported for JWT signing keys and webhook secrets. Webhook secrets are envelope-encrypted with a KEK from Infisical.
- Services fail fast at startup on missing or malformed secrets.

## Amendment (2026-11-23)
- **Actual layout.** Instance `infisical.rmwhs.com` (in-cluster, namespace `infisical`), org **HomeLab**, project **AegisPulse** (`16d178ac-eebb-4295-9243-b52b04ff3286`). The environments are **Development** and **Production**, mapped to namespaces `aegispulse-dev` and `aegispulse`. Folders and keys are listed in `deploy/infisical/secrets-catalog.yaml`.
- **No `local` environment.** Local `.env` files are always generated (`make env`) and never exported from Infisical, so laptops never hold dev or prod secrets (NFR-06). This supersedes "Local: `infisical export --env=local`".
- **Identities.** `svc_admin` (an org-level machine identity) is used only from an operator's workstation for bootstrap, seeding and rotation (Universal Auth, short-lived client secret). It is never placed in the cluster or CI. Each cluster environment gets its own operator identity (`aegispulse-operator-dev`/`-prod`), read-only to that environment, authenticated with **Kubernetes Auth** (no static credential; ServiceAccount token verified via TokenReview). Universal Auth is the fallback.
- **Generated vs external.** Data-store folders own generated passwords. Runtime folders compose connection strings by Infisical secret references, so each password exists once. External tokens (OpenObserve, LLM, ntfy) are entered by their owners.
- **Manual bootstrap.** Infisical setup steps are 🛑 MANUAL (MB-03 to MB-06, MB-08 in `docs/runbooks/manual-bootstrap.md`). The agent prepares scripts and manifests and stops; the operator runs them and reports back names only.
- **Observed state (2026-11-23).** The Infisical server is running. The Kubernetes Operator is installed (chart `secrets-operator` 0.11.18, MB-05). The environment slugs are `dev`/`prod` (MB-04).
- **Accepted homelab risk.** `svc_admin` keeps org-level Admin for simplicity. An enterprise setup would use a project-scoped admin identity, short-TTL, IP-restricted client secrets, SSO+MFA break-glass and audit export (details in `docs/runbooks/infisical.md`).

## Addendum (2026-12-01): Universal Auth, and one Infisical project per environment
- **Context.** The self-hosted Infisical (v0.167.0, free edition) has three constraints that only surfaced at MB-08.
  - **Kubernetes Auth.** It validates the Kubernetes host against a private-address guard (`blockLocalAndPrivateIpAddresses`). Every in-cluster API address resolves to a private IP. Kubernetes Auth would therefore need `ALLOW_INTERNAL_IP_CONNECTIONS=true` server-wide, which turns that guard off for the whole instance.
  - **No environment-scoped grant.** Custom project roles need the Enterprise plan ("plan RBAC restriction"), and so do folder access controls (`secretsFolderRbac`). Identity additional privileges are a legacy feature, disabled for projects created after 2026-08-20, which includes AegisPulse. The only built-in read role is Viewer, and it reads every environment of its project.
- **Decisions (owner, 2026-12-01).**
  - **Universal Auth.** Keep the server's guard on and use Universal Auth for `aegispulse-operator-dev`/`-prod`.
  - **One project per environment.** Production stays in project **AegisPulse** (`16d178ac-…`). Development moves to a new project, **AegisPulse Dev**, with a single environment, slug `dev` (MB-04b). Each operator identity is a **Viewer of its own project only**, so a dev credential cannot read prod. The script removes the identity's membership in the other project if one exists.
  - **Where the ids live.** The catalog holds the project id per environment (`environments.<env>.project`), and so do the seeder, the MB-08 script and the overlays. Lint check 5b fails a render whose `projectId` is not that environment's project.
  - `scripts/infisical/operator_identities.py` mints the client secret and writes it straight into Secret `aegispulse-infisical-universal-auth` in that namespace, via `kubectl` on stdin. The secret is never printed, never stored elsewhere, and never in git.
  - The InfisicalSecrets reference that Secret through `credentialsRef`.
- **Consequences.**
  - A static, environment-scoped, read-only credential now lives in each namespace. Mitigations:
    - lint check 5b fails if any workload reads that Secret;
    - only cluster-admin and the operator can read Secrets in the namespace; the CI deployer cannot (verified with `kubectl auth can-i`);
    - the operator itself has cluster-wide Secret access, so the ValidatingAdmissionPolicy `aegispulse-infisicalsecret-scope` (bootstrap, MB-07) denies any InfisicalSecret that points at another namespace's credentials or outputs, or at another environment's project;
    - `--rotate` mints a new secret and revokes the old ones (`docs/runbooks/key-rotation.md`).
  - The bootstrap no longer creates `aegispulse-infisical-auth` or its `system:auth-delegator` binding. This supersedes "authenticated with Kubernetes Auth … Universal Auth is the fallback" above.
  - **Dev values move.** The development values move to the new project. Re-run the seeder there, and re-enter the owner-entered dev values (MB-16 audit keys, MB-15 email, MB-10 OTLP header). Nothing was deployed yet, so no running data depends on the old dev values. Afterwards, the Development environment of project AegisPulse is deleted, so the prod Viewer holds no dev data either.
  - This supersedes the "Actual layout" project/environment line above.
  - **Registry pull credentials** (2026-12-01) follow the same path: folder `/image-pull` (a GitLab deploy token with `read_registry`, MB-19) → InfisicalSecret `aegispulse-image-pull` with an operator template → a `kubernetes.io/dockerconfigjson` Secret referenced by every AegisPulse ServiceAccount.

## Consequences
- The cluster must have the Infisical Operator installed and verified (Phase 9 bootstrap).
- Secret rotation runbooks are required.

## Verification
Phase 9: delete a key in the test namespace and confirm CrashLoop with a clear message; run a rotation drill.
