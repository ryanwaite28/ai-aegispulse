# ADR-0030 — Object-store lifecycle enforced by SeaweedFS's own lifecycle worker (sidecars in the object-store pod)

- **Status:** Accepted
- **Date:** 2026-12-21
- **Deciders:** Ryan M. Waite (decided under the standing rule to decide gaps with the project skills, 2026-12-21)
- **PROJECT.md sections affected:** §5.4, §5.6, §7.8, §11 (Phase 18)
- **Related FR/NFR:** FR-FILE-05 (quarantine), NFR-03 (capacity), §1.4.2 (data protection)

## Context
§5.6 says the object store has lifecycle rules (`quarantine/` 30 d, `tmp/` 1 d). Until now nothing configured them. Findings from 2026-12-21, on the compose store (SeaweedFS 4.54):
- `PutBucketLifecycleConfiguration` is accepted and read back, but `weed server` does not act on it. Its filer has no TTL rule for the bucket, and the per-bucket "TTL fast path" is off by default.
- Upstream documents enforcement by "a worker that runs as a scheduled job" (S3 Lifecycle wiki), invoked daily by the admin scheduler. 4.54 ships both: `weed admin` and `weed worker -jobType=s3_lifecycle`. With them running, one pass deleted a test object under a rule whose date had passed and kept an object outside the rule's prefix.
- §7.8 defines no `tmp/` prefix in any bucket, and no code writes one, so the `tmp/` rule has nothing to act on.

## Decision
We will:
- run `weed admin` (loopback only, no authentication) and `weed worker -jobType=s3_lifecycle` as two sidecar containers in the `aegispulse-objectstore` pod. They use the same image as the store and keep their state on the store's data volume (`/data/lifecycle`).
- in compose, run the same two processes as services in the objectstore's network namespace.
- have the buckets Job put one rule on `aegispulse-{env}-quarantine`: ID `quarantine-expiry`, prefix `quarantine/`, `Expiration.Days` 30. A re-run converges to exactly this rule.
- configure no `tmp/` rule. Clarification: no `tmp/` prefix exists (§7.8); a future one gets its rule with the prefix.

## Options considered
| Option | Pros | Cons |
|---|---|---|
| A (chosen): the store's own lifecycle worker, as sidecars | Standard S3 lifecycle semantics, so the rule is the same document that would go to AWS S3 (§5.6 reference column). No new image, no network exposure (loopback), no application code. | Two more processes on the storage node (measured 71 MiB + 94 MiB, CPU < 1% idle). Daily cadence: an object can outlive its 30 days by up to a day. |
| B: a files-service sweep (new action and CronJob) deleting quarantine objects older than 30 d | Visible in our own metrics and logs | New action, CronJob and code for what the store already provides, and it would differ from the S3 reference design |
| C: the per-bucket TTL fast path only | No extra process | Needs the worker anyway to remove metadata; affects only objects written after enabling |

## Consequences
- Positive: quarantined files (malware or a type mismatch) leave the store after 30 days, as §5.6 promises, in every environment.
- Negative / accepted risks:
  - The admin runs without authentication. It binds `127.0.0.1` and so is reachable only from inside the pod.
  - Expiry is "up to a day" late (upstream cadence).
  - A file's database row still says `QUARANTINED` after its object expires. A download URL for it then points at a missing object (not yet exercised). Showing an expired state is left out until it can be derived reliably (product rule on visible states).
  - Storage-tier requests grow by 20m CPU / 128 MiB per environment.
- Follow-up: dev verification after the next deploy (sidecars Running, the rule on `aegispulse-dev-quarantine`, the admin's `s3_lifecycle` job type with a worker connected).

## Verification
- Unit: `deploy/jobs/src/buckets.test.ts` (the rule on the quarantine bucket only, re-runs converge).
- Compose, 2026-12-21:
  - The buckets Job reports `aegispulse-local-quarantine (expires after 30 d)`, and the rule reads back.
  - A manual pass (`POST /api/plugin/job-types/s3_lifecycle/run` on the admin) deleted the past-date test object and kept the 26 recent quarantine objects.
  - Run as uid 1000 with a read-only root filesystem: the admin and worker work, and both probe commands exit 0.
- Dev: `kubectl apply --dry-run=server` of the rendered StatefulSet passes; runtime check after the pipeline deploys it.
