# Spec: Phase 9b, Infisical secret sync

| | |
|---|---|
| Phase / slice | 9 / 9b |
| Requirements | PROJECT.md §3 (Secrets), §5.7.1, §6.9, §9.3 (MB-06, MB-08), §10.4, NFR-06, NFR-11; ADR-0012, ADR-0017, ADR-0019, ADR-0021 |
| Owner runtime(s) | `deploy/k8s/secrets/`, `deploy/k8s/bootstrap/{dev,prod}`, `deploy/infisical/secrets-catalog.yaml` (`references`), `scripts/infisical/seed.py`, `packages/java-platform` (`RequiredEnvironmentCheck`), `ci/lint-k8s.sh`, `ci/schemas/`, `docs/runbooks/key-rotation.md` |
| Status | SOURCE-IMPLEMENTED; fail-fast verified on k3d; sync PENDING (MB-06 re-run, MB-07, MB-08) |

## Scope
1. **References.** The catalog's 49 `reference` keys get templates (`references:` in the catalog): Infisical secret references `${env.folder.KEY}` inside connection strings that use the in-cluster hosts.
   - Each password exists once, in its data-store folder, and rotates in one place.
   - `seed.py --references --broker-host <host:port>` writes them per environment and rewrites them on every run, since they hold no secret material.
   - Broker users carry `-dev` in dev (§5.7.3); vhosts are `aegispulse-{dev,prod}`.
   - `seed.py` refuses an inconsistent catalog: a reference key without a template, a template whose target is missing, or a target that is itself a reference (unit-tested).
2. **`InfisicalSecret` per folder that workloads read (17).** These live in `deploy/k8s/secrets/` and only `overlays/{dev,prod}` include them; k3d has no operator.
   - `hostAPI: https://infisical.rmwhs.com/api`, `resyncInterval: 60`.
   - `universalAuth` with `credentialsRef` Secret `aegispulse-infisical-universal-auth` in the namespace (ADR-0012 addendum 2026-12-01).
   - `secretsScope {projectId, envSlug, secretsPath: /{folder}}`, synced into `aegispulse-{folder}-secrets` (`creationPolicy: Owner`).
   - Overlays set `envSlug` and the namespaces; credentials come from the namespace's own Secret, so no identity id is in git.
3. **Universal Auth with a namespace-scoped credential** (ADR-0012 addendum 2026-12-01). Kubernetes Auth was the original plan, but Infisical v0.167.0 refuses the private in-cluster API address unless its internal-IP guard is switched off server-wide.
   - `scripts/infisical/operator_identities.py` (MB-08) sets up each identity:
     - org role no-access;
     - membership with the built-in Viewer role in its own environment's project only. There is one project per environment, because the free edition has no environment-scoped grant;
     - Universal Auth;
     - a client secret written straight into `aegispulse-infisical-universal-auth` via `kubectl` on stdin.
   - `--rotate` replaces the client secret and revokes the old ones.
4. **Startup fail-fast** (checklist item). A missing or blank required value must stop the pod with a message that names the key and never the value.
   - **Missing key:** the kubelet refuses the container: `CreateContainerConfigError: couldn't find key AMQP_URL in Secret …`.
   - **Blank value, Node / Python:** the existing kits crash with `{"key":"AMQP_URL","problem":"required"}` / `ConfigError: invalid configuration: PG_PASSWORD (required)`.
   - **Blank value, Java (gap found and fixed):** Spring resolved an empty variable to `""`, and cases started and failed per request. `java-platform` now has `RequiredEnvironmentCheck`, a `BeanFactoryPostProcessor`. It reads `aegis-startup.required` (`ENV_NAME=spring.property` entries) and aborts startup before any bean exists, with `invalid configuration: PG_PASSWORD (required)`.
     - cases requires PG_PASSWORD, AMQP_URL, AUDIT_HMAC_KEYS and AUDIT_HMAC_KEY_ID.
     - registry requires PG_PASSWORD, AMQP_URL and REDIS_URL, the values its bootstrap command also needs.
5. **Rotation runbook** (`docs/runbooks/key-rotation.md` D–G):
   - generated store and broker passwords, using the new `seed.py --rotate <folder>/<KEY>`;
   - the webhook KEK, documenting the missing re-wrap job, which is a tracked follow-up;
   - audit HMAC keys (add-only), the Studio viewer, and owner-entered tokens.

## Validation
- `ci/lint-k8s.sh` check 1: kubeconform validates `InfisicalSecret` against `ci/schemas/infisicalsecret_v1alpha1.json`. That schema is converted from the installed chart's CRD (0.11.18) by `ci/lib/crd_to_schema.py` and is strict, so a typo'd field fails (verified).
- Check 5b (`ci/lib/secret_sync_check.py`), which also fails on any auth method other than `universalAuth` with the namespace's own credentials Secret, and on any workload that reads that Secret:
  - every Secret a dev/prod workload reads is synced by an InfisicalSecret of the same render, except the bootstrap init-script Secrets;
  - no InfisicalSecret syncs an unused Secret;
  - `envSlug` equals the render's environment;
  - it reports how many still wait for MB-08.
- `scripts/infisical/test_seed.py`: references, composition per environment, broker-host validation, rotation targets, dry runs.
- `RequiredEnvironmentCheckTest`: blank, unresolvable and missing values abort, and values never appear.

## Owner steps (in order; directions in `docs/runbooks/manual-bootstrap.md` and `infisical.md`)
1. **MB-06 re-run** (MB-03 shell, dev then prod).
   - `seed.py --env E`: generates the ADR-0021 studio passwords and anything else missing.
   - `seed.py --env E --references --broker-host <shared RabbitMQ host:port>`.
   - In the Infisical UI, open `/ingestion/PG_PASSWORD` and confirm it **resolves**. This checks the reference syntax against the running version.
2. **MB-07:** `kubectl kustomize deploy/k8s/bootstrap/E | kubectl apply -f -`. This applies the Namespace, quota, RBAC, the store-init Secrets (namespaced in `bootstrap/E/store-init`) and the cluster-scoped admission policy `aegispulse-infisicalsecret-scope` (`bootstrap/cluster`). That policy confines every InfisicalSecret to its namespace's credentials, outputs, project and Infisical host.
3. **MB-08:** `scripts/infisical/operator_identities.py --env E` (dry-run first). Report the printed identity id. The agent checks read-only that the credentials Secret exists, without reading its data.
4. **Verification (agent, read-only):** `kubectl -n N get infisicalsecrets` all `Ready`, and the Secrets exist.
   - **Negative test:** an InfisicalSecret in `aegispulse-dev` with `envSlug: prod` fails to sync (NFR-06, security review i6).
