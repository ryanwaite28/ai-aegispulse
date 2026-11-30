# Phase 9a2: Data stores, `aegispulse-tools`, store Jobs, slice evidence

| | |
|---|---|
| Commit SHA | the commit adding this file (parent `71129e0`) |
| Date (UTC) | 2026-11-30 16:40 |
| Environment(s) | local: k3d 5.9.0 (k3s v1.35.5) cluster `aegispulse-local`, plus the compose stack for the tools image |
| Pipeline | the GitLab pipeline for this commit on `feature/project` |
| Verified by | agent (Claude), for owner review |
| Resulting status | Slice evidence only. Phase 9 stays IN PROGRESS. No homelab apply until MB-07 onwards |

This is slice evidence, not a phase exit. It shows that the 9a2 manifests run on a real Kubernetes cluster:
- with the `restricted` Pod Security level;
- with the ADR-0015 node layout (worker plus a tainted storage node);
- with NetworkPolicy enforcement.

The homelab clusters are untouched.

## What ran

### 1. Static gate: `make lint-k8s`
```text
Summary: 110 resources found in 1 file - Valid: 110, Invalid: 0, Errors: 0, Skipped: 0   (overlays/dev)
Summary: 111 resources found in 1 file - Valid: 111, Invalid: 0, Errors: 0, Skipped: 0   (overlays/prod)
Summary: 33 resources found in 1 file - Valid: 33, Invalid: 0, Errors: 0, Skipped: 0     (overlays/k3d-local)
Summary: 6 resources found in 1 file - Valid: 6, Invalid: 0, Errors: 0, Skipped: 0       (bootstrap/dev)
Summary: 6 resources found in 1 file - Valid: 6, Invalid: 0, Errors: 0, Skipped: 0       (bootstrap/prod)
== 4. resource budget
[dev] compute  requests cpu=735m/1000m mem=2640Mi/3072Mi  OK
[dev] storage  requests cpu=275m/500m mem=816Mi/2048Mi  OK
[prod] compute  requests cpu=1570m/2000m mem=4000Mi/4608Mi  OK
[prod] storage  requests cpu=650m/1000m mem=1600Mi/4096Mi  OK
lint-k8s: all checks passed            (trivy 0 HIGH/CRITICAL; isolation; secret refs ⊆ catalog; init copies = compose)
```

### 2. k3d parity: `make k3d-up`
Data stores run on the tainted storage agent, and Jobs run on the worker:
```text
NAME                                NODE                            STATUS
aegispulse-buckets-qmzbb            k3d-aegispulse-local-server-0   Succeeded
aegispulse-migrate-mongo-4qd5c      k3d-aegispulse-local-server-0   Succeeded
aegispulse-migrate-postgres-b9hqs   k3d-aegispulse-local-server-0   Succeeded
aegispulse-mongo-0                  k3d-aegispulse-local-agent-0    Running
aegispulse-mongo-rs-init-dhvng      k3d-aegispulse-local-server-0   Succeeded
aegispulse-objectstore-0            k3d-aegispulse-local-agent-0    Running
aegispulse-postgres-0               k3d-aegispulse-local-agent-0    Running
aegispulse-redis-0                  k3d-aegispulse-local-agent-0    Running
```
The namespace enforces `pod-security.kubernetes.io/enforce=restricted`.

Job output (trimmed):
```text
aegis-migrate: migrate schema=analytics
  cases: | Versioned | 11      | audit cutover backfill    | SQL  | 2026-11-30 16:33:56 | Success | No       |
  analytics: | Versioned | 2       | enforced rls bypass | SQL  | 2026-11-30 16:34:02 | Success | No       |
aegis-migrate: done
MIGRATED UP: 20261122000001-baseline.cjs
MIGRATED UP: 20261124000001-dead-letter-open-identity.cjs
MIGRATED UP: 20261124000002-dead-letter-tenant-identity-retention.cjs
created aegispulse-local-raw (versioned)
created aegispulse-local-quarantine
created aegispulse-local-artifacts
created aegispulse-local-archive
created aegispulse-local-analytics
created aegispulse-local-backups (versioned)
buckets: done
```

Store state checks:
```text
$ psql … pg_roles   → backup_reader mig_analytics mig_cases mig_files mig_ingestion mig_registry svc_analytics svc_cases svc_files svc_ingestion svc_registry
$ redis-cli (healthcheck ACL user) ping → PONG ;  redis-cli ping (no user) → NOAUTH Authentication required.
$ mongosh db.hello() → rs0 primary=true
```

Second full `make k3d-up` on the same cluster (idempotent): the object store rolled to the `envFrom` spec (below), and all four Jobs completed again. The buckets Job reported `exists aegispulse-local-*` for all six buckets.

### 3. NetworkPolicy negative test
A pod labelled as the buckets Job (`app.kubernetes.io/name=aegispulse-buckets`, component `migration`) is allowed only to the object store:
```text
aegispulse-objectstore:8333 OPEN
aegispulse-postgres:5432 BLOCKED
aegispulse-mongo:27017 BLOCKED
aegispulse-redis:6379 BLOCKED
```

### 4. `aegispulse-tools` image against the compose stack
```text
$ aegispulse-tools topology --check   → topology-assert: verified 6 exchanges, 58 queues, 71 bindings   (exit 0)
$ aegispulse-tools topology           → topology-assert: asserted 6 exchanges, 58 queues, 71 bindings   (exit 0)
$ aegispulse-tools topology --check  (wrong credentials) → topology-assert: FAILED Handshake terminated by server: 403 (ACCESS-REFUSED)
$ docker compose run objectstore-init → exists aegispulse-local-* … buckets: done   (idempotent re-run)
$ ci/check-layer-sizes.sh aegispulse-tools:local aegispulse-events:local → largest layer 56 MB compressed, OK
```
Both runs above used a read-only root FS with `/tmp` as tmpfs.

### 5. Suites
- `make lint` exits 0, and `make typecheck` exits 0.
- `make test-unit` exits 0. This includes `deploy/jobs` 4/4 (FR-tagged bucket tests) and contracts 18/18.
- `@aegispulse/contracts` integration suite: 5/5, Testcontainers RabbitMQ. It was rerun because `topology-assert.ts` changed.
- `ci/tests/run.sh` 12/12.
- Host `pnpm topology:assert --check` against compose still verifies.

## 9e LibreDB Studio viewer (k3d)
These are the source parts of [phase-09e](../specs/phase-09e-libredb-studio.md) (ADR-0021). The Postgres and Mongo volumes were recreated so the init scripts ran. k3d derives throwaway viewer passwords from the local admin passwords; they are never printed.
```text
postgres init: studio_reader created
mongo init: studio_reader created

-- as studio_reader (Postgres)
tenants visible: 1
rls tables readable: 31
role: bypassrls=true connlimit=3 default_transaction_read_only=on,statement_timeout=30s,log_statement=all
insert into registry.tenants …            → ERROR: cannot execute INSERT in a read-only transaction
set default_transaction_read_only = off; insert … → ERROR: permission denied for table tenants
delete from cases.audit_log               → ERROR: permission denied for table audit_log
create table public.t(x int)              → ERROR: cannot execute CREATE TABLE in a read-only transaction

-- as studio_reader (Mongo, aegispulse_events)
collections: 8 ; find: ok ; insert: Unauthorized ; admin.system.users: Unauthorized ; other db: Unauthorized

-- NetworkPolicy, probes from other namespaces
libredb-studio -> aegispulse-postgres:5432 OPEN
libredb-studio -> aegispulse-mongo:27017 OPEN
libredb-studio -> aegispulse-redis:6379 BLOCKED
libredb-studio -> aegispulse-objectstore:8333 BLOCKED
not-studio -> aegispulse-postgres:5432 BLOCKED      (and mongo, redis, objectstore BLOCKED)

$ ci/lint-libredb.sh   (in make lint-k8s, check 7)   → lint-libredb: ok
$ seed_merge.py selftest → 13/13 ok:
  - other project's entry kept;
  - stale aegispulse entry replaced;
  - idempotent;
  - registering dev keeps prod, removing prod keeps dev;
  - credential patch only for changed keys;
  - lint rejects a literal password, a cross-environment reference, and roles ['*'].
```
- **Not shown:** an RLS-bypass read of a tenant row. The k3d stores hold no tenant data yet, so the bypass is shown by the role attribute, not by a row. 9a3, with the runtimes and seed, can show it with data.
- **Not run:** `register.sh` against a real Studio. It needs the shared release and the operator (MB-17); only its merge logic is tested offline.
- **Cleanup:** the classifier blocked deleting the two probe namespaces (`libredb-studio`, `not-studio`), in line with the project's deny rule on namespace deletion. They remain in the throwaway k3d cluster until `make k3d-down`.

## Defects found and fixed in this slice
1. **The Node images could not start on Kubernetes.** `USER node` is non-numeric, so `runAsNonRoot` cannot be verified and the kubelet refuses the container. `node-service.Dockerfile` and `tools.Dockerfile` now use `USER 1000:1000`, the same user. This was a 9a1 latent defect, found while building 9a2.
2. **`render.sh` silently rendered to the wrong path on Kubernetes.** ConfigMap and projected volumes use `..data` → `..<timestamp>` symlinks, which plain `find` does not follow. It now uses `find -L … ! -path '*/..*'`, and compose output is unchanged (verified).
3. **Mongo data files were created read-only.** The keyfile's `umask 0377` was inherited by `mongod`; it is now scoped to a subshell. Reaching that cause first meant fixing a second-order issue: a leftover read-only keyfile after a restart, now removed with `rm -f` before writing.
4. **`topology-assert` was a silent no-op when run through a symlinked package path** (exit 0, nothing asserted). The main-module check now compares real paths, and the same fix is applied to `buckets.ts`.
5. **The k3d script skipped the Jobs' shared ServiceAccount**, because of the migration label filter. It is now applied explicitly.
6. **Mongo rs-init exhausted its retries after the Mongo pod was recreated.** k3s took more than 5 minutes to program the new pod IP's NetworkPolicy rules. The Job now retries inside the container for up to 5 minutes per attempt, and the re-run reported `rs0 ready (attempt 2)`. The Mongo migration Job gets `backoffLimit: 6` (it is idempotent).
7. **gitleaks false positives (`generic-api-key`) on `key: S3_…` reference lines.** Fixed without touching the allowlist:
   - the buckets Job and the object-store render container load the non-secret `aegispulse-env-config` with `envFrom`;
   - the render container loads its whole `aegispulse-objectstore-secrets` folder with `envFrom`, since its template uses every key;
   - `ci/lint-k8s.sh` check 5 now also validates `envFrom` Secret names against the catalog folders.

## Observations
- On k3s, a brand-new pod's first connections can be refused for a few seconds while the NetworkPolicy controller programs its rules. Two Job first attempts hit this (`ECONNREFUSED`), and their retries succeeded. The Jobs' `backoffLimit` and Flyway `connectRetries` absorb it. The homelab runs k3s with the same controller, so the same retries apply there.

## Not covered here (honest gaps)
- **Runtimes, a broker, and the topology and registry-bootstrap Jobs on k3d:** 9a3.
- **Seed Job:** moved to 9c with `make env-reset`.
- **Homelab placement on `optiplex-tower`, the Infisical-synced Secrets, and the real `AMQP_URL_TOPOLOGY`:** the first apply, after MB-07…MB-16.
