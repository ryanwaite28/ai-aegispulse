# Spec: Phase 9e, LibreDB Studio data-store viewer (dev + prod)

| | |
|---|---|
| Phase / slice | 9 / 9e: source parts now (before the first homelab apply); registration after the first apply of each environment (9c) |
| Requirements | ADR-0021; NFR-06, NFR-07; §1.4.2; §5.7.2, §5.7.3, §5.7.5; [LibreDB context](../libredb-studio-context.md) |
| Owner runtime(s) | `deploy/compose/init/{postgres,mongo}` (+ k8s copies), `deploy/k8s/base/{postgres,mongo}`, `deploy/libredb/`, `ci/lint-libredb.sh`, `deploy/infisical/secrets-catalog.yaml` |
| Status | Source parts SOURCE-IMPLEMENTED and k3d-verified ([evidence](../evidence/phase-09a2.md#9e-libredb-studio-viewer-k3d)); registration PENDING (MB-06 re-run, MB-17) |

## Why now (project-manager + architect)
- **Roles must exist before first init.** `docker-entrypoint-initdb.d` runs only on an empty data volume, and the homelab stores have never been applied. Adding `studio_reader` now means the first apply creates it. Adding it after would need a manual superuser step per environment.
- **Small, and on the path.** It touches the 9a2 store manifests while they are fresh. The registration itself needs live stores, so it follows each environment's first apply (9c), next to the other first-deploy steps.
- It is a slice of Phase 9 (platform integration), not a new phase. No FR changes; it serves the platform-operator persona under NFR-07.

## Scope
**In:**
- PostgreSQL (`aegispulse` DB, all five schemas) and MongoDB (`aegispulse_events`).
- `dev` and `prod`. "QA" in the request maps to `dev`, the only non-prod environment (ADR-0020).
- Read-only, managed, admin-only connections.

**Out:** Redis, the object store and RabbitMQ (ADR-0021 option B), local compose, and any write access.

## Who does what
| Step | Automated by the AI session | Manual (owner / operator) |
|---|---|---|
| 1. ADR, plan, spec, runbook | ✅ ADR-0021, PROJECT.md, this spec, MB-17 | review |
| 2. Principals in the init scripts (`studio_reader`, created only when its password env is set) | ✅ compose originals + k8s copies, k3d-verified | — |
| 3. Catalog keys `PG_STUDIO_PASSWORD`, `MONGO_STUDIO_PASSWORD` (`hex24`) | ✅ catalog | 🛑 re-run `scripts/infisical/seed.py` for dev and prod (MB-06 flow) so Infisical generates them |
| 4. NetworkPolicy: postgres :5432 and mongo :27017 ← namespace `libredb-studio` | ✅ base manifests, lint, k3d test | — |
| 5. Seed entries `deploy/libredb/aegispulse-connections.yaml` + `ci/lint-libredb.sh` | ✅ | — |
| 6. `deploy/libredb/register.sh {register\|remove} [dev] [prod]` | ✅ written, shellchecked, dry-run tested against a fake ConfigMap | 🛑 run it (needs read on the AegisPulse store Secrets and write on two `libredb-studio` objects; never CI, never the agent) |
| 7. One-time Studio seeding bootstrap (shared Helm release, context doc "Step 0") | ✅ the script stages first: it creates the seed Secret/ConfigMap with real AegisPulse entries, then prints `STAGED` and the values change (2026-12-01 order fix) | 🛑 owner then enables seeding on the shared release; a re-run verifies |
| 8. Verify in the UI | — | 🛑 sign in, check the four AegisPulse connections and the "Seed sources" card; report "done" plus any undefined-variable message |
| 9. Evidence + ledger | ✅ from the owner's report and read-only `kubectl get` (once MB-14 restores access) | — |

## Principals (created by the init scripts)
PostgreSQL (`01-roles-schemas.sh`), only `if [[ -n "${PG_STUDIO_PASSWORD:-}" ]]`:
```sql
CREATE ROLE studio_reader LOGIN PASSWORD :'pw' BYPASSRLS CONNECTION LIMIT 3;
GRANT pg_read_all_data TO studio_reader;
GRANT CONNECT ON DATABASE aegispulse TO studio_reader;
ALTER ROLE studio_reader SET default_transaction_read_only = on;
ALTER ROLE studio_reader SET statement_timeout = '30s';
ALTER ROLE studio_reader SET log_statement = 'all';
```
MongoDB (`01-users.js`), only when `MONGO_STUDIO_PASSWORD` is set: `studio_reader` with `[{ role: "read", db: "aegispulse_events" }]`.

The StatefulSets pass the passwords as `secretKeyRef` with `optional: true`. The stores start without them, but then no viewer role exists. `make k3d-up` generates throwaway values for them, so the k3d run exercises the roles.

## Seed entries (`deploy/libredb/aegispulse-connections.yaml`)
| id | type | target |
|---|---|---|
| `aegispulse-dev-postgres` | postgres | `aegispulse-postgres.aegispulse-dev.svc.cluster.local:5432`, db `aegispulse`, user `studio_reader`, password `${AEGISPULSE_DEV_PG_PASSWORD}` |
| `aegispulse-dev-mongo` | mongodb | `connectionString: "${AEGISPULSE_DEV_MONGO_URI}"` |
| `aegispulse-prod-postgres` | postgres | `aegispulse-postgres.aegispulse.svc.cluster.local:5432`, password `${AEGISPULSE_PROD_PG_PASSWORD}` |
| `aegispulse-prod-mongo` | mongodb | `connectionString: "${AEGISPULSE_PROD_MONGO_URI}"` |

Every entry has `roles: ["admin"]`, `managed: true`, `readOnly: true`, `group: "AegisPulse"` and `environment: development|production`.

The URI is composed by `register.sh`:
```
mongodb://studio_reader:<pw>@aegispulse-mongo.<ns>.svc.cluster.local:27017/aegispulse_events?authSource=admin&directConnection=true
```

## `register.sh` behaviour
- **Preconditions:** `KUBECONFIG` is set explicitly, and the namespace `libredb-studio` and the deployment `libredb-libredb-studio` exist.
- **If seeding is not enabled yet** (no `libredb-seed` in the deployment), the script stages:
  - it creates the seed Secret and ConfigMap with real AegisPulse entries, never an empty list;
  - it skips the Studio restart and prints `STAGED` plus the values change for the owner.
- It never edits the Helm release. Staging first avoids enabling seeding against a missing or empty ConfigMap.
- **Credentials:**
  - Read with `kubectl get secret … -o jsonpath | base64 -d`, then sent as a JSON merge patch on stdin (`kubectl patch --patch-file /dev/stdin`). Nothing is passed on argv, echoed or written to disk.
  - Only `AEGISPULSE_{DEV,PROD}_{PG_PASSWORD,MONGO_URI}` keys are touched.
- **ConfigMap:**
  - Fetch, drop entries whose id starts with `aegispulse-` and append this repo's entries for the requested environments.
  - Validate: parses, version `"1"`, unique ids, ≥1 connection.
  - Apply. Other projects' entries are kept byte-for-byte in meaning.
- **Restart:** a rollout restart of Studio only if a credential key changed, compared by hash in memory.
- **`remove`:** drops the entries and keys, then restarts.

## Tests / evidence
- `ci/lint-libredb.sh` runs in `make lint-k8s` and CI `lint:manifests`.
- `register.sh` dry-run self-test (`deploy/libredb/register.sh selftest`) runs the merge logic on a fixture ConfigMap holding another project's entry: that entry survives and the AegisPulse entries are replaced idempotently.
- k3d, in [phase-09a2](../evidence/phase-09a2.md):
  - `studio_reader` SELECT across tenants succeeds, INSERT and DDL fail;
  - Mongo find succeeds, insert fails;
  - a pod in a namespace named `libredb-studio` reaches 5432 and 27017, and a pod in another namespace does not.
- Homelab: the MB-17 report, plus a read-only check of the Seed sources status.
