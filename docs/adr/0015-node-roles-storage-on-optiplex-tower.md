# ADR-0015 — Node roles: data stores on `optiplex-tower`, app compute on `optiplex`

- **Status:** Accepted
- **Date:** 2026-11-22
- **Deciders:** Ryan M. Waite
- **PROJECT.md sections affected:** §1.5, §3 (NFR-03, NFR-12), §4.3, §5.3, §5.4, §9.3, §11 (Phase 9), §13.1, Appendix A18
- **Related:** ADR-0006 (Kustomize on homelab k3s; amended by this ADR), ADR-0011 (object store), ADR-0014 (dev/prod capacity watch)

## Context
Until now the cluster had two nodes. `elitedesk-800` (4 vCPU / 24 GiB) is the control plane and also runs GitLab, the CI runner, ingress, monitoring, Infisical, RabbitMQ, and OpenObserve. `optiplex` (4 vCPU / 15 GiB, ~100 GB OS disk) is tainted `dedicated=storage` for data stores. No AegisPulse data store had been deployed yet, so **no PV is bound to `optiplex`** (verified 2026-11-22: all nine cluster PVs are on `elitedesk-800`).

A third node joined: **`optiplex-tower`** (8 vCPU / ~30 GiB, Ubuntu 26.04.1, k3s agent). It has a 256 GB OS disk and a **dedicated 1 TB SATA SSD for application data**. It also has an unrelated legacy NTFS disk, which is out of scope and never used.

Forces:
- `local-path` PVs are RWO and bound to one node forever (K3S_CONTEXT §3.6). Data must live where the disk is, and only `optiplex-tower` has a large disk set aside for it.
- PostgreSQL, MongoDB (WiredTiger cache), and SeaweedFS turn spare RAM into page cache. The node with the most RAM serves them best.
- ADR-0014's capacity watch: prod plus awake dev comes to about 2.7 vCPU of requests on `elitedesk-800`, which already carries GitLab and CI. App compute is the cluster's tightest resource.
- Data stores and app pods should not compete for memory or disk I/O on one node. A memory-hungry app pod must never push a database out.

## Decision
We will:
1. **Make `optiplex-tower` the storage node.** It gets the labels `node-role.kubernetes.io/storage=true` and `dedicated=storage`, and the taint `dedicated=storage:NoSchedule`.
   - The 1 TB SSD is formatted ext4 with the label `k3s-data` and mounted at `/mnt/data`.
   - `/mnt/data/k3s-storage` is bind-mounted over the default local-path directory, `/var/lib/rancher/k3s/storage`. Every local-path PV on that node therefore lands on the SSD, without changing the k3s-managed `local-path-config`, which k3s re-applies on restart.
   - `k3s-agent` gets `RequiresMountsFor=` on both paths. If the SSD is missing, the node goes NotReady instead of writing database files to the OS disk.
   - This is scripted in `deploy/bootstrap/10-storage-node-disk.sh`.
2. **Re-role `optiplex` as an app-compute worker.** Remove its storage taint and labels, and add `node-role.kubernetes.io/worker=true`. This is scripted in `deploy/bootstrap/20-node-roles.sh`, which refuses to run if any PV is bound to `optiplex`.
3. **Leave the manifests' storage selector unchanged.** Data-store StatefulSets keep `nodeSelector: {dedicated: storage}` and the matching toleration. Only the node carrying the label changes, so `ci/check-resource-budget.sh` and `deploy/k8s` need no edits.
4. **Steer stateless workloads to the worker.** AegisPulse stateless workloads (Deployments, CronJobs, Jobs) carry a *preferred* node affinity (weight 100) for `node-role.kubernetes.io/worker=true`.
   - They fill `optiplex` first and spill onto `elitedesk-800` only when it is full.
   - The ClamAV Deployment, whose 2 Gi signature PVC binds where it first lands, carries a *required* affinity for the worker, so its PVC binding is deterministic.
5. **Use tiers, not hostnames, in the §5.4 / NFR-03 budgets.** The compute tier is `elitedesk-800` + `optiplex` (8 vCPU), and the storage tier is `optiplex-tower`. The budget numbers do not change; Phase 9 measurements may revise them with evidence.

## Options considered
| Option | Pros | Cons |
|---|---|---|
| A (chosen): tower = dedicated storage; optiplex = app worker | Data sits where the disk and RAM are. Hard isolation between DB I/O and memory and app pods. App compute grows by 4 vCPU and gets off the control-plane node. No manifest changes, because the selector is the same label. | About 6 vCPU on the tower stay idle for AegisPulse. Accepted: the cluster can later move shared stateful services such as RabbitMQ and OpenObserve there (K3S_CONTEXT §8). |
| B: tower = storage **and** general compute (no taint) | Uses all 8 vCPU | App pods compete with databases for page cache and disk I/O, and an OOM on that node can take a database with it. This loses the isolation the manifests already encode. |
| C: keep `optiplex` as storage and use the tower for compute | Nothing to relabel | Data on a ~100 GB OS disk while the 1 TB SSD sits unused. The databases get the smaller-RAM node. |
| D: Longhorn or another replicated storage system across nodes | Volumes are no longer node-bound | Needs replicas on several disks of similar size (only one large data disk exists). Adds a resource-hungry storage control plane. The ADR-0006 constraints ruled out in-cluster operators for v1. |

## Consequences
- Positive:
  - Data stores get 1 TB of SSD and ~30 GiB of node RAM.
  - App pods leave the control-plane/GitLab node first, which relieves the ADR-0014 capacity watch.
  - A data-disk failure takes the node NotReady loudly, rather than causing silent data divergence on the OS disk.
- Negative / accepted risks:
  - There is still no HA. The storage node is a single point of failure for every AegisPulse data store (NFR-12 off-node backups cover it).
  - About 6 vCPU of the tower stay unused by AegisPulse.
  - The worker node is new, so dev and prod stateless pods can now land on two nodes. Operators must read `-o wide` output per node.
- Follow-up work (with phase):
  - Run `10-storage-node-disk.sh` on the tower and `20-node-roles.sh` from the workstation. This is a one-time platform step, recorded in Phase 9 evidence.
  - Phase 9 manifests: the preferred worker affinity on stateless workloads, the required affinity on ClamAV, and a pod-placement assertion in the evidence (data stores on `optiplex-tower`, nothing stateless there).
  - Cluster (outside AegisPulse): the k3s version skew. The agents run v1.37 against a v1.36 server, which is outside the Kubernetes skew policy; upgrade the server first. There is also the API server certificate missing the Tailscale address. Both are tracked in K3S_CONTEXT §8.

## Verification
- `CHECK_ONLY=1 deploy/bootstrap/20-node-roles.sh` shows the storage labels and taint on `optiplex-tower` only.
- On the tower, `findmnt /mnt/data` and `findmnt /var/lib/rancher/k3s/storage` both resolve to the `k3s-data` filesystem.
- Phase 9 exit evidence: `kubectl get pods -o wide` in both namespaces shows postgres, mongo, redis, and objectstore on `optiplex-tower`, and stateless pods on `optiplex` (spilling to `elitedesk-800` only under pressure). Each storage PV's node affinity is `optiplex-tower`, and its path is on the SSD.

## Addendum (2026-12-01): `optiplex-tower` also hosts CI image builds
- **Context:** pipeline 82 ran the 15 kaniko builds (ADR-0022) on the shared runner, competing with lint and test jobs on `elitedesk-800` (control plane + GitLab) and `optiplex`. Node images took about 22 min (28 s on a fast workstation), Java images about 35 min, and `lint:node` about 31 min. `optiplex-tower` has 8 vCPU / 31 GiB with about 27% CPU and 32% memory requested. The owner offered it as a build node.
- **Decision:** a second GitLab Runner release, `gitlab-runner-build` (`deploy/bootstrap/gitlab-runner-build/values.yaml`, MB-18).
  - **Placement:** it takes only jobs tagged `aegis-build`. Its job pods are pinned to `optiplex-tower` and tolerate `dedicated=storage`.
  - **Priority:** they run at PriorityClass `ci-build-low` (-100, never preempts), so under node pressure the kubelet evicts builds before any data store.
  - **Caps:** at most 3 builds at once, each limited to 2 CPU / 4 GiB. Each build reserves 10 GiB of ephemeral storage, capped at 20 GiB. Pipeline 83 showed why the reservation matters: 6 unreserved builds were evicted for disk pressure on `optiplex`, along with a `trivy-system` pod.
  - **Disk:** ephemeral storage is on the 256 GB OS disk, so build I/O never touches the 1 TB data SSD that backs the PVs.
- **Unchanged:**
  - Data stores and their PVs stay on this node.
  - AegisPulse runtime pods never schedule here (no toleration).
  - The existing runner keeps all other jobs.
  - The §5.4 tier budgets cover workloads, not CI pods. CI is bounded by the runner caps above.
- **Verification:**
  - `build:images` jobs run on `optiplex-tower`.
  - No data-store pod is evicted or restarted during a pipeline.
  - Build durations are recorded in the Phase 10 evidence.
- **Verified 2026-12-01, pipeline 87:**
  - all 15 builds on `optiplex-tower` at `ci-build-low`;
  - Node images 1.5–3.7 min and Java images about 5 min, previously 22–35 min on the shared runner;
  - no data-store pod restarted and no pod was evicted on the node during the build window.

## Addendum (2026-12-07): dev stateless Deployments may also run on `optiplex-tower`
- **Context:** dev verification (pipelines 154–163) kept hitting CPU contention on the worker. During a smoke run `optiplex` (4 vCPU) ran at 71–91% CPU with CPU limits promised at 536%, while `optiplex-tower` (8 vCPU) ran at about 13%. Probes timed out and a files-service validation starved its own API. Memory was not the constraint on any node. The scheduler never spilled anything, because it places by requests and dev requests are small (1.25 vCPU for the whole namespace).
- **Decision (owner, 2026-12-07, "for now"):** `optiplex-tower` still hosts every data store, and may now also run stateless dev pods.
  - **Mechanism:** the kustomize component `deploy/k8s/components/storage-node-spill`, used by `overlays/dev` only. The 12 stateless Deployments get a toleration for `dedicated=storage` and a second preferred node affinity (weight 100) for `node-role.kubernetes.io/storage=true`, equal to the worker preference. The scheduler then balances them over the two nodes by requested resources. `elitedesk-800` stays the last choice.
  - **Why equal weight and not "worker first":** a strict order would change nothing, since the worker never runs out of *requested* CPU.
- **Unchanged:**
  - Data stores and their PVs stay pinned to the storage node (`nodeSelector: {dedicated: storage}`).
  - ClamAV keeps its required worker affinity (its signature PVC is bound to `optiplex`).
  - CronJobs and one-off Jobs keep the worker preference.
  - Prod does not use the component.
  - The §5.4 tier budgets count workload classes, not nodes, so `ci/check-resource-budget.sh` is unaffected.
- **Accepted risk:** this is Option B above for dev pods: they share memory and page cache with the databases of both environments. It is bounded by the dev pods' memory limits (about 13 GiB in total against 31 GiB on the node, 38% in use on 2026-12-07) and by the namespace quota. If a data store is ever evicted or OOM-killed on this node, remove the component from `overlays/dev`.
- **Verification:** after the next dev deploy, `kubectl get pods -n aegispulse-dev -o wide` shows where the stateless pods landed, all four data stores still on `optiplex-tower` with no restart, and `verify:dev:netpol` still refuses every forbidden connection (the policies select pods, not nodes).
- **Observed 2026-12-07, pipeline 165:**
  - **Placement:** all 12 stateless Deployments landed on `optiplex-tower`, none on `optiplex`. With equal preference the scheduler picks the node with the lower share of requested resources each time, and the tower stayed lower throughout (39% of CPU requested against 70%). So in practice the dev runtimes moved to the tower; only ClamAV, the CronJobs and the one-off Jobs remain on the worker.
  - **Load during the smoke run:** `optiplex-tower` 16–22% CPU, `optiplex` 45–61% (it also runs workloads outside AegisPulse).
  - **Data stores:** all four still on the tower, no restart.
  - **Smoke:** 367 of 367, in about 10 minutes (about 15 before).
  - **Still slow:** the registry ran at its 1 CPU limit while hashing and its `/livez` took up to 1.7 s. That is the pod's own limit, not node contention.

## Addendum (2026-12-07): the build runner's job cache lives on `optiplex-tower`
- **Context:** neither GitLab runner had a cache backend, so no `cache:` in the pipeline ever persisted (pipeline 167). Dependencies, the Trivy database and the SonarQube scanner were downloaded by every job, and the scan-result reuse of slice 10e could not work. Owner decision 2026-12-07: add a cache.
- **Decision:** the `aegis-build` runner mounts one local-path volume, `aegis-build-cache`, at `/cache` in every job pod and uses it as its cache directory (`deploy/bootstrap/gitlab-runner-build/`, MB-26). A weekly CronJob deletes archives not written for 14 days.
- **Why a volume and not an object store:** all of this runner's job pods run on this node, so a ReadWriteOnce volume is shared by all of them. An S3 cache would add a service, a bucket and a credential for the same result.
- **Accepted risks:**
  - The volume is on the data SSD, next to the data stores' volumes. local-path enforces no size; the prune job and the small number of cache keys (one per lockfile) are the bound. If it grows past its 40 Gi request, lower the prune age.
  - Every job on this runner can read and write the whole cache, so a job on an unprotected branch could alter an archive that a protected branch later restores. Accepted for a single-owner project whose branches are all pushed by the owner or the agent; revisit before outside contributors get pipelines.
  - The shared runner still has no cache. Its lint and test jobs (17–29 min in pipeline 169) only benefit if they move to `aegis-build`, which is a separate decision on that runner's concurrency.
- **Unchanged:** build pods' scratch space stays on the OS disk; data stores and their PVs are untouched.
- **Verification:** the PV's node is `optiplex-tower`; a second pipeline's jobs log "Successfully extracted cache"; `scan:images` reports reused results for unchanged images; no data-store pod restarts.


## Addendum (2026-12-14): CI integration test pods run on `optiplex-tower`
**Owner decision, 2026-12-14** ("do both": move the test pods and add local pre-push checks).

- **Problem:** the three `test:integration:*` jobs (ADR-0025: Testcontainers containers as kubedock pods) failed at container start in every pipeline from 183 to 202. Their pods were pinned to the worker `optiplex`, measured at 98–99% CPU through pipeline 183 and 91% on 2026-12-14, shared with the shared-runner jobs and the dev pods. `optiplex-tower` ran at 14–45%. The suites pass on the workstation.
- **Decision:** kubedock selects `node-role.kubernetes.io/storage=true` and bases every pod on `ci/kubedock-pod-template.yaml`, priority class `ci-build-low` (−100, never preempts), the class the CI image builds on that node already use. The requests stay 100m CPU / 256 Mi per pod, within the `aegispulse-ci-it` quota (4 CPU, 8 Gi requests).
- **Trade-off:** ephemeral test databases now share the node with the dev and prod data stores. The priority class keeps them from displacing a data store; the quota bounds them; they live only for a job. If a data store's latency or the node's memory pressure shows them as the cause, the fallback is to run the three jobs one after another on the worker.
- **Verification:** the next pipelines' integration jobs (pod placement from the kubedock log, `kubectl top node optiplex-tower` during a run).
- **Measured, 2026-12-14 (pipeline 205):** the tower's CPU *requests*, not its usage, ran out. 514 `FailedScheduling: Insufficient cpu` events were recorded at 46–62% CPU use; some test pods waited more than 100 s. At rest 3.9 of the 8 allocatable CPU are reserved (mostly dev and prod data stores); a pipeline adds build-runner job pods (500m each, up to 3) and every test pod (100m). Pipeline 204's Java suite failed at container launch for this reason. **Follow-up decision:** the three integration jobs share `resource_group: ci-integration` and run one after another, the fallback named above (sonarqube waits for them, so the pipeline takes up to about 15 minutes longer). The 100m test-pod request stays: lower requests starved the pods before (pipeline 168).


## Addendum (2026-12-15): the unit-test jobs run on `optiplex-tower` too, and idle platform apps there reserve less CPU
**Owner decision, 2026-12-15** ("Write the MB step", MB-30).

- **Problem:** pipelines 213, 214 and 215 failed on CI load, not on code:
  - The events Parquet unit test took 5,555 ms on the runner and 85 ms on the workstation, past Vitest's 5 s timeout.
  - `test:node` took 42 minutes.
  - Test containers timed out at start, and a broker refused a quorum queue right after starting.

  The image builds, integration suites and SonarQube already run on `optiplex-tower` through the project's `aegis-build` runner. The three unit-test jobs (`test:node`, `test:python`, `test:java`, with lint inside them) still run on the shared runner, whose pods land on the saturated worker `optiplex`.
- **Measured, 2026-12-15:**
  - The tower used about 0.7 of its 8 CPU while 4.9 CPU were requested.
  - Four platform apps there requested far more than they used: midpoint 500m (5m used), DefectDojo uwsgi 200m (about 4m), Dependency-Track API 250m (41m) and Nextcloud 150m (7m).
- **Decision:**
  1. The three unit-test jobs carry `tags: [aegis-build]`, so they run on the tower at priority `ci-build-low` like the other CI pods.
  2. The `aegis-build` runner's `concurrent` goes from 3 to 5.
  3. The four apps' CPU *requests* drop to 100m / 50m / 100m / 50m. Their limits are unchanged, so they still burst. This frees about 800m of requests.
- **Budget:**
  - Platform requests about 3.1 CPU after the change.
  - Up to 5 CI job pods at 500m each.
  - kubedock test pods at 100m each, one suite at a time (`resource_group: ci-integration`).

  That is about 6.6 of 8 CPU at the busiest. The data stores keep their own requests, and every CI pod is `ci-build-low`, so none can displace them.
- **Trade-off:** unit tests now share the storage node with the data stores. The fallback is to move the `tags` back; each step is undone by a Helm upgrade with the old values.
- **Verification (agent):**
  - the job pods' node and durations in the next pipeline;
  - `kubectl top node` during it;
  - `kubectl describe node optiplex-tower` allocated requests;
  - no `FailedScheduling` events.
- **Verified, pipeline 217 (commit 2832bba, MB-30 partial: midpoint and DefectDojo requests not yet lowered).** `kubectl` was sampled every 30 s for the whole pipeline (128 samples).
  - All three unit-test jobs ran on `optiplex-tower` and passed: `test:node` took 168 s (1076–2797 s in pipelines 213–215), `test:python` 269 s (1545–2566 s), `test:java` 132 s (2739–2847 s).
  - Tower CPU: median 19%, maximum 87%, never at or above 95%.
  - `FailedScheduling` did occur: with five CI pods at once, the fifth `aegis-build` pod waited for CPU ("Insufficient cpu", `preemptionPolicy=Never`), from about 30 s up to about 3 minutes. Every pod started. This is a queue, not a failure; lowering the midpoint and DefectDojo requests (the rest of MB-30) shortens it.
  - Still open: `optiplex` had a median of 77% and was at 96–99% from 13:52 to 13:56, while the integration test pods (pinned to it, ADR-0025) ran. `test:integration:node` failed to see RabbitMQ start, and `test:integration:python` failed with an AMQP RPC timeout. Both retries passed (766 s and 254 s) once the worker was at 53–61%. Moving the integration test pods is a separate owner decision.
  - Correction (pipeline 221): each job pod reserves 1000m, not 500m. The helper container's request defaults to its 500m limit. Five pods plus the tower's 3.3 CPU at rest exceed 8 CPU, so two image scans waited past the runner's 10-minute poll timeout. MB-31 sets the helper request to 50m (550m per pod).
