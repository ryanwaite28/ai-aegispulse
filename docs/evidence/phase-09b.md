# Phase 9b: Infisical secret sync, slice evidence

| | |
|---|---|
| Commit SHA | the commit adding this file (parent `e379bee`) |
| Date (UTC) | 2026-11-30 |
| Environment(s) | local: k3d `aegispulse-local`; offline renders |
| Verified by | agent (Claude), for owner review |
| Resulting status | SOURCE-IMPLEMENTED; sync itself pending MB-06b, MB-07 and MB-08 (no cluster access from this workstation) |

## Static checks (`make lint-k8s`)
- **Schema:** `InfisicalSecret` is validated against `ci/schemas/infisicalsecret_v1alpha1.json` (strict, from the installed chart 0.11.18 CRD); dev renders 126 resources, prod 127, all valid, 0 skipped. A typo'd field fails with `additional properties 'secretPath' not allowed` (negative test).
- **Coverage (check 5b):**
  ```text
  [dev] 17 synced Secrets; operator identity pending (MB-08) on 17 InfisicalSecrets
  [prod] 17 synced Secrets; operator identity pending (MB-08) on 17 InfisicalSecrets
  ```
- **Seeder:** `scripts/infisical/test_seed.py` passes 11 tests.
  - All 49 reference keys have templates whose targets are real material.
  - Composition is correct per environment: dev uses `svc_*-dev` and `aegispulse-dev`, with no prod reference.
  - Broker-host validation, rotation targets and dry runs are covered.

## Startup fail-fast on k3d (checklist item)
| Case | Runtime | Result |
|---|---|---|
| Key removed from the Secret | ingestion | `CreateContainerConfigError :: couldn't find key AMQP_URL in Secret aegispulse-local/aegispulse-ingestion-secrets` |
| Blank value | ingestion (Node kit) | CrashLoopBackOff, `{"level":"fatal","msg":"startup failed","issues":[{"key":"AMQP_URL","problem":"required"}]}` |
| Blank value | data-intel (Python kit) | CrashLoopBackOff, `aegis_platform.config.ConfigError: invalid configuration: PG_PASSWORD (required)` |
| Blank value | cases (Java), **before** | Started anyway, logging `outbox relay poll failed … Could not open JDBC Connection` every poll (not fail-fast) |
| Blank value | cases (Java), **after** `RequiredEnvironmentCheck` | CrashLoopBackOff, `java.lang.IllegalStateException: invalid configuration: PG_PASSWORD (required)` |

No message contains a value. Afterwards `make k3d-up` restored every Secret, and `make k3d-smoke` returned 200 / 200 / 200.

## Suites
- `RequiredEnvironmentCheckTest` (java-platform): blank, unresolvable and missing values abort, and the message never contains a value.
- `:java-platform:check`, `:cases:test`, `:registry:test`: BUILD SUCCESSFUL.
- `:cases:integrationTest`, `:registry:integrationTest`: BUILD SUCCESSFUL. Both services still start when their tests supply properties directly.

## Observations
- A stopped and restarted k3d cluster loses the k3d-only broker's users (no persistence), so services get `ACCESS_REFUSED`. `make k3d-up` re-runs the broker init; this is now documented in `scripts/dev/k3d.sh`.
- The webhook KEK cannot be rotated without losing existing source secrets: ingestion holds one KEK and has no re-wrap job. This is documented in `key-rotation.md` E and tracked as a Phase 9 follow-up.

## Not covered (needs the owner)
- **MB-06b:** writing the references, and confirming the `${env.folder.KEY}` syntax resolves on the running Infisical.
- **MB-07 / MB-08:**
  - the first real sync (`kubectl get infisicalsecrets` Ready);
  - the identity ids replacing `PENDING-MB-08`;
  - the NFR-06 negative test (a dev identity cannot sync prod).

## Admission policy `aegispulse-infisicalsecret-scope` (2026-12-01)
- **Applied** with the MB-07 re-run on the homelab cluster (`validatingadmissionpolicy… created`, binding `created`).
- **Live test:** `kubectl apply --dry-run=server --as system:serviceaccount:<ns>:aegispulse-ci-deployer`, using the rendered overlay CRs. Nothing was persisted: `kubectl get infisicalsecrets -A` shows 0.

| CI token | Case | Result | Message |
|---|---|---|---|
| aegispulse-dev | dev CR as rendered | allowed | |
| aegispulse | prod CR as rendered | allowed | |
| aegispulse-dev | credentialsRef → `aegispulse` | denied | credentialsRef must be this namespace's aegispulse-infisical-universal-auth |
| aegispulse-dev | projectId/envSlug → prod | denied | secretsScope must be this environment's own Infisical project and environment |
| aegispulse-dev | managed Secret in `aegispulse` | denied | every managed Secret must be in this namespace |
| aegispulse-dev | other hostAPI | denied | hostAPI must be the AegisPulse Infisical instance |

- **Before applying:** 8/8 scenarios on k3d against the real CRD, which also covered an extra auth method and a legacy token reference.
- **Operator identities (MB-08):** each is a Viewer of its own environment's project only. Credentials Secrets are present in both namespaces (checked by key names only).
- **Pending:** the runtime sync (`InfisicalSecret` → `Ready`) at the first pipeline deploy.
