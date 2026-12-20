# Runbook — Platform alerts (PROJECT.md §9.7, NFR-07)

**When to use:** an AegisPulse alert arrives on ntfy (`aegispulse-alerts` for prod, `aegispulse-alerts-dev` for dev, low priority). The alert name ends in the environment (`aegispulse-outbox-lag-dev`). Dead-letter alerts (`aegispulse-dlq-*`) have their own runbook: [dlq.md](dlq.md).

**Where the definitions live:** `deploy/observability/alerts/*.json`, loaded per environment by `scripts/observability/load_alerts.py` (operator-run, MB-10). Locally, `make check-alerts` evaluates every alert against the compose stack's OpenObserve.

**First look, for every alert:** open the dashboard named under the alert below (OpenObserve, org `aegispulse`), filter on the environment, and find the service or queue the alert names. Logs are in the logs stream, filtered by `env` and `service`. Traces are reached through a log's `traceId`.

## outbox-lag
A runtime's oldest unpublished outbox row has been older than 60 s for 5 min. Its relay is not publishing.
1. Dashboard **Messaging**, panel "Outbox lag by runtime": which `service_name`?
2. That runtime's logs, `msg` starting with `outbox.`: a broker refusal (`PRODUCER_NOT_ALLOWED`, unroutable) or a connection problem.
3. The broker is up and the runtime is ready (`/readyz`)? A relay that cannot publish fails its readiness check. Restarting the pod only helps if the broker connection is stuck.
4. Rows are never lost: once publishing works, the relay drains them in order.

## consumer-errors
More than 5% of a queue's deliveries in 5 min went to retry, to the dead-letter queue or back to the queue.
1. Dashboard **Messaging**, panel "Deliveries by outcome": which queue, and which outcome?
2. Mostly `retry`: a dependency is slow or down (logs `DEPENDENCY_UNAVAILABLE`, `CIRCUIT_OPEN`). It recovers by itself when the dependency does; check the dependency.
3. Mostly `dead_letter`: follow [dlq.md](dlq.md).
4. `requeue`: the retry or dead-letter copy could not be published, so the original went back to the queue. Look at the broker first.

## webhook-rejections
More than 20% of webhook deliveries in 10 min were rejected.
1. Dashboard **Pipeline Overview**, panel "Webhook rejections by reason and source".
2. One source, reason `signature` or `skew`: the publisher's secret or clock is wrong, or someone is sending forged deliveries. Contact the publisher; rotate the source secret if it may have leaked ([key-rotation.md](key-rotation.md)).
3. Reason `replay`: the publisher is resending old deliveries. Expected after a publisher outage; otherwise treat as a replay attempt.
4. Reason `schema`: the publisher changed its payload.
5. Reason `source`: deliveries for an unknown or deleted source key.
Never loosen a signature, skew or replay check to make rejections go away.

## api-latency
The gateway's p95 over 10 min is above 500 ms (the SSE stream is left out).
1. Dashboard **Pipeline Overview**, panel "Gateway p95 by route": one route or all?
2. One route: its trace waterfall shows which downstream service or query is slow.
3. All routes: the gateway or the node is short of CPU (`kubectl top pod -n <namespace>`), or a shared dependency (registry token issuance, Redis) is slow. Dashboard **Platform**.

## archive-failures
At least one routed event failed to be archived in 5 min. Each failure is retried and then dead-lettered, so an event is not lost while the dead letter exists.
1. Events logs, `level` error, around the alert time: the Mongo error.
2. Mongo up and primary? A failover produces a short burst; it clears without action.
3. Anything still failing after the retries is in `events.archive.q.dlq`: replay it once the cause is fixed ([dlq.md](dlq.md)).

## audit-chain
`cases` logged `audit.chain.broken`: the keyed audit chain did not verify (FR-AUD-03). Treat it as a possible tampering incident.
1. Do not modify the audit table, and do not run migrations or data fixes on `cases` until it is understood.
2. `GET /v1/audit/verify` (COMPLIANCE_AUDITOR) names the first broken sequence number and tenant.
3. Compare that row with the database backup from before the alert. Escalate to the owner with the sequence number, tenant and time; the chain itself is the evidence.

## pod-restarts
A pod's containers restarted more than 3 times in 15 min. Needs kube-state-metrics in the AegisPulse OpenObserve org (MB-10); until then the alert is skipped by the loader.
1. `kubectl -n <namespace> get pod <pod> -o jsonpath='{.status.containerStatuses[*].lastState}'`: `OOMKilled`, or an exit code.
2. `kubectl -n <namespace> logs <pod> --previous`: the last lines before the restart.
3. Liveness probe failures: the pod at its CPU limit (dashboard **Platform**) or a blocked event loop.
