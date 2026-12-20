# Spec — NFR-07 — Metrics, logs in OpenObserve, alerts and dashboards as code

| | |
|---|---|
| Phase | 18 — Observability, Synthetic Monitoring & Chaos (`PROJECT.md` §11, workstream Observability), slices 18f–18h |
| Owner runtime(s) | every runtime (kits); `scripts/observability/` (operator loader); `scripts/dev/dlq_alert_check.py` (local check) |
| Status | SOURCE-IMPLEMENTED; local results in §8; dev loading waits for MB-10 (ntfy, MB-28) and pod metrics (MB-32) |
| Related NFRs | NFR-07 (metrics list, logs, "alert rules exported as code"), NFR-02 (redelivery), NFR-10 (breakers) |
| Related ADRs | ADR-0014 (no active tooling against prod), ADR-0019 (keyed audit chain) |

## 1. Requirement (verbatim from PROJECT.md)
> - [ ] Dashboards + alerts as code (§9.7) imported into OpenObserve; alert → ntfy wiring

§9.7: "OpenObserve alerts (as code in `deploy/observability/alerts/*.json`): DLQ spike (FR-MSG-04), outbox lag > 60 s/5 min, consumer error rate > 5%/5 min, webhook rejection rate > 20%/10 min, p95 API latency > 500 ms/10 min, archive write failures > 0/5 min, audit chain failure (log match), pod restarts > 3/15 min → ntfy webhook (prod alerts → `aegispulse-alerts`; dev alerts → `aegispulse-alerts-dev`, low priority). Dashboards: Pipeline Overview (ingress rate, latency, rejections), Messaging (queue depth, consumer lag, retries, DLQ), Classification (stage mix, disagreement, overrides), Cases (opened/escalated/resolved, policy outcomes), Platform (CPU/mem per pod vs limits, OOMs, restarts)."

NFR-07 metrics: `http_server_duration`, `aegispulse_webhook_rejected_total`, `aegispulse_outbox_lag_seconds`, `aegispulse_consumer_processed_total{queue,outcome}`, `aegispulse_consumer_lag_messages`, queue depth (RabbitMQ Prometheus plugin), `aegispulse_archive_writes_total`, `aegispulse_file_upload_duration`, `aegispulse_inference_duration{model}`, `aegispulse_classification_stage_total{stage,source}`, `aegispulse_case_transitions_total{to}`, `aegispulse_correlation_truncated_total`.

## 2. Behavior

### 2.1 What was missing (found 2026-12-17)
- Six NFR-07 metrics were not emitted by any runtime: `consumer_lag_messages`, `archive_writes_total`, `file_upload_duration`, `inference_duration`, `classification_stage_total`, `case_transitions_total`. The archive-failure alert depends on one of them.
- The TS services' HTTP histogram had no `http_route` label: Fastify routes are not visible to the plain HTTP instrumentation, so latency could not be split by route and the SSE stream (open for minutes) could not be left out of p95.
- No runtime sent logs to OpenObserve. Logs went to stdout only; the cluster's collector ships pod logs into OpenObserve's `default` org, which the AegisPulse org's alerts cannot query. The Java services had `OTEL_LOGS_EXPORTER=none` since Phase 1. The audit-chain alert is a log match, so it had nothing to match.
- Pod CPU, memory and restart metrics also reach only the `default` org (kubelet stats); kube-state-metrics is not shipped to OpenObserve at all.

### 2.2 Metrics (slice 18f)
Semantics are recorded in PROJECT.md NFR-07 (Clarification 2026-12-17, slice 18f):

| Metric | Where | Counted when |
|---|---|---|
| `http_server_request_duration{http_route}` | TS kit (`createHttpServer` hook), Java/Python already | the route template from Fastify's routing is handed to the HTTP instrumentation; unmatched requests carry no route |
| `aegispulse_consumer_lag_messages{queue}` | TS, Java, Python kits | messages ready in each consumed queue, by passive declare (TS and Java on each collection, Python every 15 s); no sample while the broker cannot answer |
| `aegispulse_archive_writes_total{outcome}` | events `archiveEvent` | `archived`, `duplicate`, `replay`, `failed` (the failure is rethrown: retry, then DLQ) |
| `aegispulse_classification_stage_total{stage,source}` | events archive, Stage 2, override | `RULES` once per new record; `AI_SCANNER` when a scan result is recorded; `ANALYST` per applied override; `source` = resulting `classification_source` |
| `aegispulse_file_upload_duration{mode}` | files `completeUpload` | seconds from `initUpload` (row `created_at`) to INITIATED → UPLOADED; `single` or `multipart` |
| `aegispulse_inference_duration{model}` | risk-scoring, scanner (classifier, adjudicator), doc-extraction (NER, classifier) | one model call, labelled with the model version, success or failure |
| `aegispulse_case_transitions_total{to}` | cases `CaseService` | each recorded status (OPEN included), after the transaction commits; a rolled-back or duplicate transition counts nothing |

### 2.3 Logs (slice 18g)
- Every runtime also exports its log lines over OTLP to OpenObserve, the **same redacted line** stdout gets. TS: a second pino stream hands each serialized line to the forwarder `startTelemetry` installs. Python: a structlog processor after redaction. Java: `OtlpLogForwarder`, a Logback appender built from `AegisJsonFormatter.fields`, emits through the Java agent's logs bridge.
- The agent's own Logback capture stays off (`OTEL_INSTRUMENTATION_LOGBACK_APPENDER_ENABLED=false`): it reads raw events, with full stack traces and unredacted messages, and would bypass the formatter's redaction (NFR-07, §12 rule 18).
- Record shape: body = `msg`, severity = `level`, attributes = the other fields (`env`, `service`, `tenantId`, `traceId`, …; nested values as JSON text). The stream is whatever the OTLP headers name (`default` when none); the environment is selected by `env`.
- A forwarding failure is swallowed: stdout keeps working.

### 2.4 Alerts and dashboards (slice 18h)
- `deploy/observability/alerts/platform.json`: outbox lag, consumer errors, webhook rejections, API latency, archive failures, pod restarts (PromQL). `deploy/observability/alerts/audit-chain.json`: audit chain (SQL over the logs stream). DLQ spike/depth unchanged.
- `deploy/observability/dashboards/*.json`: the five §9.7 dashboards, OpenObserve v5 format, each with custom variables `env`, `vhost`, `namespace`: loaded once for the org, the environment is chosen in the UI.
- `scripts/observability/load_alerts.py` (MB-10, operator-run) also upserts the dashboards (by title, update with the stored hash), scopes `http_*` metrics like `aegispulse_*`, `kube_*` metrics by namespace, and SQL alerts by `env = '<env>'` in the stream given by `--logs-stream` (an SQL alert without the `{env}` filter is refused).
- Product decision (value hierarchy 4, operability): the webhook rejection rate's denominator is the gateway's request count on `/v1/webhooks/:sourceKey`, so gateway-level refusals (429, 413) are in the denominator but not the numerator. Rejections are counted by ingestion, where the checks run. No new metric is needed.
- Product decision: the p95 latency alert leaves out `/v1/stream` (SSE connections last minutes by design and would hold p95 above 500 ms permanently).
- Clarification: "consumer error rate" counts the outcomes `retry`, `dead_letter` and `requeue` over all deliveries of the queue.

## 3. Data & migrations
None.

## 4. Contracts
None (no route, event or schema changes). New OTel standard env vars for the Java services in compose and `deploy/k8s/base/{cases,registry}` (PROJECT.md §10.4).

## 5. Layer placement
- Metrics are recorded in service-layer code (`src/service/`, `..service`, `service/`) through the kits' meter helpers; no transport types enter service or domain code. The cases counter uses Micrometer, like the Java kit's existing counters.
- Log forwarding and the HTTP route hook live in the kits (`packages/*-platform`).
- Alert and dashboard definitions are data under `deploy/observability/`; the loader is an operator script.

## 6. Security & observability
- Redaction: forwarded records are the redacted lines; tests prove a password and a token never reach the forwarder (TS, Python) or the exported record (Java), and the Java agent's raw capture is off.
- `http_route` carries templates only, never ids from the path.
- The loader reads OpenObserve credentials from the environment only and never prints them; the local checker reads the local login in memory from the compose config.

## 7. Tests
| Test | Proves |
|---|---|
| `services/events/src/service/archive.metrics.test.ts` | archive outcomes (archived ×2, duplicate, replay, failed) and one `RULES` stage per new record |
| `packages/ts-platform/src/http/http-route.test.ts` | a real request gets the route template, an unmatched one none (fails without the hook) |
| `packages/ts-platform/src/logging/log-forwarding.test.ts` | forwarded = stdout line, redacted; nothing after stop; mapping to OTLP fields; a throwing forwarder leaves stdout working |
| `packages/py-platform/tests/unit/test_log_forwarding.py` | the same for Python |
| `packages/py-platform/tests/unit/test_amqp_backlog_inference.py` | backlog per queue, dropped when unreadable; inference duration on success and failure |
| `packages/java-platform/.../OtlpLogForwarderTest` | exported record = redacted fields, body/severity/timestamp; a stopped forwarder sends nothing |
| `PlatformIntegrationTest.backlogGaugeReportsTheMessagesWaitingInTheConsumedQueue_NFR_07` | real broker: gauge 0, then 3 after three publishes |
| `CasesIT.transitionsFollowTheTableAndDuplicateKeysAreNoOps_FR_CASE_02_FR_CASE_03` | rolled-back transition counts nothing, a committed one once, a duplicate key nothing |
| `scripts/observability/test_load_alerts.py` | scoping of `http_`/`kube_` (label names inside matchers untouched), SQL scoping and refusal, dashboards upserted by title with hash, the five §9.7 dashboards each select the environment |

## 8. Runtime acceptance
Local run, 2026-12-20, compose stack rebuilt from this change (every image; `cases` and `registry` again after the Java export fix below):

- **Metrics in OpenObserve:** every new stream present with data: `aegispulse_archive_writes_total`, `aegispulse_classification_stage_total` (`RULES/RULES`, `AI_SCANNER/AI_SCANNER`, `AI_SCANNER/RULES`, `ANALYST/ANALYST`), `aegispulse_file_upload_duration`, `aegispulse_inference_duration`, `aegispulse_consumer_lag_messages` (events, files, ingestion, orchestrator, data-intel, doc-extraction, cases), `aegispulse_case_transitions_total{to}` (cases E2E: OPEN, ENRICHING, CLEARED, RESOLVED, …). `http_server_request_duration` carries `http_route` as the template (`/v1/files/:fileId`, `/v1/tenants/:tenantId`, …).
- **Defect found and fixed: Java meters were never exported.** The Java agent's Micrometer bridge is off by default, so no `aegispulse_*` meter of `cases` or `registry` reached OpenObserve (this already applied to `aegispulse_outbox_lag_seconds` and `aegispulse_consumer_processed_total` before this slice), and the agent's resources carried no `deployment_environment_name`, which every alert and dashboard selects on. Fix: `OTEL_INSTRUMENTATION_MICROMETER_ENABLED=true` and `OTEL_RESOURCE_ATTRIBUTES=deployment.environment.name=…` (`$(AEGIS_ENV)` in the manifests) for both Java services. With the bridge on, a single service exported 137 streams, mostly duplicates of the agent's JVM and HTTP metrics, some under the broker's `rabbitmq_` prefix, so the kit records only `aegispulse_*` meters (`MeterFilter`, test `onlyPlatformMetersAreRecordedSoTheAgentExportsNoBootDuplicates_NFR_07`). After the fix: 4 Java streams (`aegispulse_case_transitions_total`, `_consumer_lag_messages`, `_consumer_processed_total`, `_outbox_lag_seconds`), all with `deployment_environment_name=local`.
- **Logs over OTLP:** the `default` logs stream holds records from all 11 runtimes with `env=local`. The redaction check now also searches it: 19 runtimes' output, 195 spans, 56 log records, 10 seeded values, 0 hits.
- **Alerts:** `make check-alerts` evaluates every alert query against local data: all valid. Firing as expected locally: `aegispulse-dlq-depth` (dead letters the E2E suite creates on purpose) and `aegispulse-api-latency` (p95 0.67 s right after an E2E run). `aegispulse-pod-restarts` has no local data (Kubernetes). The audit-chain SQL alert was also created (disabled) in local OpenObserve and deleted again.
- **Dashboards:** the five dashboards loaded into local OpenObserve twice through `Loader.upsert_dashboards` (create, then update with the stored hash); all 30 panel queries answer 200 with `env=local`. Empty locally: broker queue depth (no RabbitMQ metrics) and the four pod panels (MB-32).
- **E2E:** full run 479 passed, 7 failed, 2 skipped. Every failure was a file left `UPLOADED` because ClamAV had been OOM-killed in the Docker VM. After restarting `clamav`, `files.e2e` and `log-redaction` passed 11/11 and `cases.e2e` passed after each Java rebuild.
- **Unit and integration:** `make lint`, `make typecheck` and `make test-unit` exit 0. Integration suites: contracts 6, tests 33, ts-platform 29, orchestrator 3, ingestion 37, events 57, files 27, Python 33, java-platform 16, cases 21, registry 36, all passed. The first `make test-integration` ran beside the compose stack and lost ingestion and events files to container start timeouts (no assertion failed); each passed when run again with the stack stopped.
- **Dev (2026-12-20):** pipeline 244 (`ff66dbc`) deployed the kits and the Java exporter settings; smoke, netpol and ZAP passed and the promotion record was written. Pipeline 243 had failed only on ZAP (OOM, heap sizing; fixed in `ci/scan-zap.sh`).
- **Not yet verified:** the new metric streams and OTLP log records read back from dev OpenObserve (needs a read credential), alert loading and ntfy delivery (operator-run after ntfy is installed, MB-10/MB-28), pod metrics (MB-32).

## Open questions
- Pod CPU/memory/restart metrics in the AegisPulse org: needs a change to the cluster's OpenObserve collector (MB-32). Until then `aegispulse-pod-restarts` is skipped by the loader (exit 3) and the Platform dashboard's pod panels are empty.
