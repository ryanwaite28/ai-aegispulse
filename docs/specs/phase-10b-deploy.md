# Spec: Phase 10b, `deploy:dev` (and the shared deploy/rollback path)

| | |
|---|---|
| Phase / slice | 10 / 10b |
| Requirements | PROJECT.md §9.2 (deploy script sequence, release record), §9.6 (rollback), §5.3 (pre-rollout Job order), §9.8 / ADR-0020 (`feature/project` → dev), NFR-13 (forward-only migrations) |
| Owner runtime(s) | `ci/deploy.sh`, `ci/rollback.sh`, `ci/lib/kube-login.sh`, `.gitlab-ci.yml` (`check:deploy-render`, `deploy:dev`), `ci/install-k8s-tools.sh` (kubectl) |
| Status | SOURCE-IMPLEMENTED; MB-12 done 2026-12-01 (GitLab CE 19.5.5). The first run (pipeline 92) reached the topology Job: 17 InfisicalSecrets synced, stores ready, mongo-rs-init complete. It stopped on registry pulls (403) → MB-19 |

## Behaviour
1. **Login.** The job logs in as the namespace-scoped CI deployer (MB-07 Role) with `AEGIS_DEPLOY_SA_TOKEN_{DEV,PROD}` (MB-12).
   - API and CA default to in-cluster values from the job pod.
   - The token goes only into a 0600 kubeconfig (bash `printf` builtin, never argv).
   - A `can-i create deployments` probe fails early with a clear message.
2. **Pin.** Every image in `ci/images.tsv` must have a well-formed digest in `ci-out/digests`, from this pipeline's `build:images`. The job pins them into a copy of the overlay with `kustomize edit set image … @sha256`, renders, and refuses any unpinned AegisPulse image.
3. **Signatures (§9.2 step 2).** `cosign verify` runs when `COSIGN_PUBLIC_KEY` is set. Prod refuses without it. Dev warns until `sign:images` exists.
4. **Apply, in the k3d-proven order:**
   1. shared objects;
   2. InfisicalSecrets, waiting for `secrets.infisical.com/ReadyToSyncSecrets=True`. The deployer cannot read Secrets, so the CR status is the signal;
   3. data stores and NetworkPolicies (StatefulSet rollouts);
   4. Jobs: `mongo-rs-init` → `topology` → `migrate-postgres` → `migrate-mongo` → `buckets`. Each is deleted, applied, then waited for `complete`;
   5. runtimes, CronJobs and edge, then `registry-bootstrap` (idempotent);
   6. Deployment rollouts (300 s each).
5. **Rollback (§9.6).** Before applying, the job fetches the previous release from the last successful `deploy:<env>` job's artifacts (job token). If any Deployment is not ready, `ci/rollback.sh` re-applies that digest set to the runtimes only.
   - The Role has no ReplicaSet access, so `rollout undo` is not an option.
   - Migrations, data stores and Secrets are untouched (NFR-13).
6. **Release record (§9.2 step 7).** `ci-out/releases/<env>/<sha>.json` and `latest.json` (env, sha, registry, image→digest), kept as artifacts for 90 days. This is what prod promotes.

## Pipeline
- **`check:deploy-render`:** every pipeline that built images (`feature/project`, `hotfix/*`, MRs) runs `DEPLOY_RENDER_ONLY=1` for dev and prod. There is no cluster access; it catches digest and render problems early.
- **`deploy:dev`:** `feature/project` / `hotfix/*` only. Its token is a protected variable scoped to environment `dev`, so only this job receives it. The rule does not test the variable, because environment-scoped variables are not a reliable rules input; a missing token fails `ci/deploy.sh` with a clear MB-12 message.
  - `environment: dev`, `resource_group: dev`, `interruptible: false`.
- **Later in Phase 10:** prod (`deploy:prod` on `main`/tags, manual), signing, smoke, ZAP and netpol verification.

## First deploy (owner steps around it)
- **MB-09 topic pass:** run it right after the first `aegispulse-topology` Job, because services need topic permissions on the exchanges it declares. Until then their publishes fail and are retried by the kit.
- **MB-15:** sign in as the platform admin and change the generated password.
- **MB-17:** stage → enable seeding → verify.

## First run findings (pipeline 92, 2026-12-01)
- **Image pulls:** the registry refused anonymous pulls (project `internal`).
  - **Fix:** InfisicalSecret `aegispulse-image-pull`, rendered by the operator template into a dockerconfigjson Secret, and `components/image-pull` adds it to every ServiceAccount (dev/prod). Credentials come from a GitLab deploy token (MB-19).
  - **Verified:** a server-side dry run as the dev CI deployer passed the CRD and the admission policy.
- **Job order:** applying the Jobs' ServiceAccounts by label also created the `migrate-postgres` Job before topology. `deploy.sh` and `k3d.sh` now apply only the ServiceAccount documents.

## Validation (done, offline)
In the CI image (`uv:0.13.9-python3.13-trixie-slim` + `ci/install-k8s-tools.sh`), with fake digests:
- **Pinning:** dev and prod render with 23 image references pinned (15 images) and 0 unpinned; the digest values were checked.
- **Failures with clear messages, before any cluster access:**
  - a missing digest;
  - a malformed digest;
  - no token;
  - prod without a cosign key;
  - a rollback given another environment's release.
- **Config:** the GitLab CI lint API validates it, and `deploy:dev` is absent until the variable exists.
