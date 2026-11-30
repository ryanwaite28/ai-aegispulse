# Spec — Phase 9a: Kubernetes manifests (Kustomize base + overlays)

| | |
|---|---|
| Phase / slice | 9 / 9a (9a1 runtimes + edge + jobs; 9a2 data stores + k3d parity) |
| Requirements | PROJECT.md §5.1–§5.7, §5.9, §9.1–§9.3, §9.8; NFR-03, NFR-05, NFR-06, NFR-11, NFR-15; ADR-0006, ADR-0014, ADR-0015, ADR-0018, ADR-0020 |
| Owner runtime(s) | `deploy/k8s/`, `ci/lint-k8s.sh`, `ci/check-resource-budget.sh` |
| Status | 9a1 SOURCE-IMPLEMENTED, validated offline (`make lint-k8s`: kubeconform 83/84/6/6 valid, trivy 0 HIGH/CRITICAL, budget OK, isolation OK, secret refs ⊆ catalog); 9a2 PENDING |

## Scope
Kubernetes resources for every Phase 0–8 runtime, as Kustomize, validated without a cluster: `kustomize build | kubeconform -strict`, `trivy config`, the resource budget, and the cross-environment check. Nothing is applied to the homelab cluster in 9a. The first apply follows the owner's manual steps MB-07, MB-08, MB-09, MB-10, MB-11, MB-15 and MB-16.

## Layout
```
deploy/k8s/
  bootstrap/            # cluster-admin only (MB-07): Namespace, ResourceQuota, LimitRange, aegispulse-ci-deployer SA+Role+RoleBinding
    base/ · dev/ · prod/
  base/                 # everything the CI deployer may manage (no Namespace/Quota objects: its Role cannot)
    common/             # default-deny NetworkPolicy, allow-dns
    {component}/        # deployment|statefulset, service, serviceaccount, configmap, networkpolicy (+ pvc, pdb)
    cronjobs/ · jobs/ · ingress/
  overlays/dev/ · overlays/prod/ · overlays/k3d-local/
```

## Configuration split
- **`aegispulse-env-config`** (per overlay, `configMapGenerator`): the environment-specific keys. These are `AEGIS_ENV`, `JWT_AUDIENCE` (`aegispulse-dev` / `aegispulse`), `JWT_ISSUER`, `LOG_LEVEL`, `OTEL_EXPORTER_OTLP_ENDPOINT`, `OTEL_SERVICE_NAMESPACE`, `S3_ENDPOINT`, `S3_REGION`, `S3_FORCE_PATH_STYLE`, `S3_BUCKET_PREFIX` (`aegispulse-dev` / `aegispulse-prod`), `PUBLIC_OBJECTS_URL` (`https://aegispulse-objects.rmwhs-dev.space` / `…rmwhs.com`) and `JWT_SIGNING_KEY_CURRENT_KID`.
- **`aegispulse-{component}-config`** (base): environment-agnostic keys, translated from compose with in-cluster names. Examples: `REGISTRY_URL=http://aegispulse-registry:8084`, `PG_HOST=aegispulse-postgres`, `CLAMAV_HOST=aegispulse-clamav`, the internal service URLs (§10.4), `PG_USER`, `SERVICE_CLIENT_ID`, feature flags.
- **Secrets:** only `secretKeyRef` to `aegispulse-{folder}-secrets`, which the Infisical Operator syncs in 9b. The keys are exactly the compose secret keys of that runtime. They are a subset of the folder in `deploy/infisical/secrets-catalog.yaml`, checked by `ci/lint-k8s.sh`. Cases adds `AUDIT_HMAC_KEYS` / `AUDIT_HMAC_KEY_ID` (catalog `external`, MB-16).
- Platform endpoints (OpenObserve OTLP, RabbitMQ inside `AMQP_URL`) are overlay values and are verified read-only at the first apply (MB-09, MB-10). They are not assumed from documentation.

## Workloads (§5.4)
- One Deployment, Service and ServiceAccount per runtime, with `automountServiceAccountToken: false`.
- Pod `securityContext`: `runAsNonRoot`, `seccompProfile: RuntimeDefault`. Container: `allowPrivilegeEscalation: false`, `readOnlyRootFilesystem: true`, drop ALL, with an `emptyDir` at `/tmp`.
- Probes: liveness `/livez` (10 s × 3), readiness `/readyz` (5 s × 2), startup `/livez` (30 × 2 s; JVM 60 × 2 s).
- Requests and limits are the prod values from §5.4 in base. The dev overlay halves requests and keeps limits; `ci/check-resource-budget.sh` enforces NFR-03 per tier.
- Affinity: stateless pods get a preferred (weight 100) `node-role.kubernetes.io/worker=true`. ClamAV gets a required worker affinity (its PVC).
- Gateway: 2 replicas in prod with a PDB (`minAvailable: 1`), and 1 in dev with no PDB.
- Images: base names `aegispulse-{component}`; overlays map them to `registry.rmwhs.com/apps/aegispulse/{component}`. The committed tag is the non-`latest` placeholder `pending-ci`. The Phase 10 pipeline sets `@sha256:` digests (`kustomize edit set image`), and the prod lint refuses anything but digests at deploy time.

## NetworkPolicies (§5.7.5)
- `aegispulse-default-deny` (ingress + egress) and `aegispulse-allow-dns` in every namespace. The overlays are identical and contain no cross-namespace rule between dev and prod.
- **Ingress is the precise side.** Each component's `aegispulse-{component}-ingress` allows only its callers (§5.7.4) on its port. Examples: gateway and console ← `ingress-nginx`; registry ← every AegisPulse pod (JWKS, token issuance); cases ← gateway, orchestrator and scheduler CronJobs; risk-scoring ← orchestrator; clamav ← files; postgres ← ingestion, files, registry, cases, data-intel, migration Jobs and backup; and so on.
- **Egress:**
  - same-namespace AegisPulse pods; the precision comes from the receiving pod's ingress rule;
  - `rabbitmq` namespace :5672 for messaging runtimes;
  - `openobserve` namespace :5080 for all;
  - 0.0.0.0/0 :443 for ingestion and files only (SSRF guard in code);
  - ntfy for the orchestrator.
- The object store's in-cluster port is **8333** (SeaweedFS S3). §5.7.5's "9000" was compose's host mapping, corrected in PROJECT.md.

## Edge (§5.9)
Three Ingresses (`aegispulse-console`, `aegispulse-api`, `aegispulse-objects`) with `ingressClassName: nginx-external` and `ssl-redirect: "false"`.
- **API:** `limit-rps 20`, burst ×3, `proxy-body-size 2m`. The SSE paths (Phase 17) get `proxy-buffering off` and `proxy-read-timeout 3600`.
- **Objects:** `proxy-body-size 100m`, `proxy-request-buffering off`.
- **Hosts:** each overlay names only its own environment's hosts.

## CronJobs (implemented jobs only; more land with their phases)
| CronJob | `JOB` | Schedule (UTC) |
|---|---|---|
| `aegispulse-cron-secret-expiry` | `ingestion-secret-expiry` | `7 * * * *` (hourly) |
| `aegispulse-cron-file-sweep` | `files-orphan-sweep` | `*/15 * * * *` |
| `aegispulse-cron-retention` | `files-retention` | `30 3 * * *` (daily) |
| `aegispulse-cron-enrichment-timeouts` | `cases-enrichment-timeouts` | `*/5 * * * *` |
| `aegispulse-cron-auto-resolve` | `cases-auto-resolve` | `15 4 * * *` (daily) |
| `aegispulse-cron-audit-verify` | `cases-audit-verify` | `45 1 * * *` (nightly; Sunday runs are full verifications, ADR-0019) |

Each CronJob runs `scheduler-trigger` with the SERVICE credentials (`aegispulse-scheduler-trigger-secrets`), with `concurrencyPolicy: Forbid`, `startingDeadlineSeconds: 300`, `successfulJobsHistoryLimit: 1` and `failedJobsHistoryLimit: 3`. A non-zero exit (including `failedCount > 0`) fails the Job, so CronJob alerting fires. Backups are 9d.

## Jobs (pre-rollout, §5.3, ordered topology → migrations → Deployments)
| Job | Image | Notes |
|---|---|---|
| `aegispulse-migrate-postgres-{sha}` | `aegispulse-migrate` (exists: Flyway, all five schemas as `mig_*`) | `backoffLimit: 1`, `ttlSecondsAfterFinished: 86400` |
| `aegispulse-migrate-mongo-{sha}` | **new** `aegispulse-tools` image | migrate-mongo as `mig_events` |
| `aegispulse-topology-{sha}` | **new** `aegispulse-tools` image | `topology-assert` as `aegis_topology`. Broker grants are applied by MB-09 from the generated tables (ADR-0018), never by a Job |
| `aegispulse-registry-bootstrap-{sha}` | `aegispulse-registry` (`bootstrap-platform-admin`) | first PLATFORM_ADMIN (FR-TEN-09, MB-15) |
| `aegispulse-seed-{sha}` (dev only) | `aegispulse-tools` | the demo tenants (§5.3: dev all, prod demo only) |

**Design decision: one `aegispulse-tools` image** (Node 24 + the contracts package compiled + `migrate-mongo` + the seed script). One small image serves every node-based one-shot Job, rather than an image per Job (§5.4 capacity, ADR-0006 supply chain). It is added to `make images` and the Phase 10 build matrix. It holds no secrets and receives them from `secretKeyRef` like the runtimes.

## Data stores (9a2)
- StatefulSets for postgres, mongo (`rs0` with an init Job), redis and objectstore. Each has `nodeSelector: {dedicated: storage}` **and** the `dedicated=storage:NoSchedule` toleration from the first apply, and `local-path` PVCs (prod sizes §5.3, dev sizes §5.4).
- Init containers render the same templates compose renders: `deploy/compose/init/{postgres,mongo,redis,objectstore}`. The k8s copies live under `deploy/k8s/base/{store}/files/`, because Kustomize's load restrictor forbids parent paths. `ci/lint-k8s.sh` fails if a copy differs from its compose original.

## Validation (`ci/lint-k8s.sh`)
1. `kustomize build` each overlay and `bootstrap/{dev,prod}` → `kubeconform -strict -summary`. CRDs (`InfisicalSecret`) are checked by the schema catalog or skipped by kind, with the reason stated.
2. Cross-environment check: a dev render contains no `rmwhs.com` host, no namespace `aegispulse`, and no `aegispulse-prod` vhost or bucket; the prod render contains no `rmwhs-dev.space`, no `aegispulse-dev`; no `:latest` anywhere.
3. `trivy config --severity HIGH,CRITICAL --exit-code 1` on the renders.
4. `ci/check-resource-budget.sh` (NFR-03 per tier).
5. Secret keys referenced ⊆ catalog folder keys; k8s template copies equal the compose originals.

## Tests / evidence (9a)
- `ci/lint-k8s.sh` output for dev, prod, bootstrap and k3d-local.
- 9a2: `make k3d-up` brings the k3d-local overlay up, then `/readyz` for every runtime, a smoke request through the k3d ingress and `kubectl get pods -o wide`.
- Cluster evidence (placement on `optiplex-tower`, dev and prod pods) comes with the first real apply after the MB steps.

## Open items (owner, before the first apply)
- MB-07 (namespaces, quotas, deployer SAs via `deploy/k8s/bootstrap`).
- MB-08 (operator identities).
- MB-09 (broker grants from the generated tables).
- MB-10 (OpenObserve org, streams, token).
- MB-11 (Cloudflare hosts).
- MB-15 (first PLATFORM_ADMIN).
- MB-16 (audit HMAC keys).
- `kubectl` access from this workstation currently times out (K3S_CONTEXT §8, MB-14 `tls-san`). Read-only checks wait for it.
