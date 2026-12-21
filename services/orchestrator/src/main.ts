// orchestrator composition root: config → telemetry → logs → owned clients → probes → saga consumers → HTTP.
// No business logic here: sagas live in src/service/orchestrators/; adapters only parse and dispatch.
import { amqpReadyCheck, createAmqpClient } from "@aegispulse/ts-platform/amqp";
import { buildVersion } from "@aegispulse/ts-platform/build-info";
import { ConfigError, loadConfig } from "@aegispulse/ts-platform/config";
import { connectWithRetry, HealthRegistry, Lifecycle } from "@aegispulse/ts-platform/health";
import { createHttpServer, registerHealthRoutes } from "@aegispulse/ts-platform/http";
import { createLogger } from "@aegispulse/ts-platform/logging";
import { getMeter, startTelemetry } from "@aegispulse/ts-platform/telemetry";
import { configSchema, PORT, SERVICE, type Config } from "./config.js";

import { consumeClassifiedSignals } from "./adapters/amqp/correlation.consumer.js";
import { consumeCorrelationRequests } from "./adapters/amqp/correlation-request.consumer.js";
import { ClassifiedSignalSaga } from "./service/orchestrators/classified-signal.saga.js";
import { consumeNotifications } from "./adapters/amqp/notify.consumer.js";
import { CaseCorrelationSaga } from "./service/orchestrators/case-correlation.saga.js";
import { consumeExtractionReviews } from "./adapters/amqp/review.consumer.js";
import { NtfyClient } from "./clients/ntfy.client.js";
import { NotificationDispatch } from "./service/notification-dispatch.js";
import { consumeTransactions } from "./adapters/amqp/txn.consumer.js";
import { SagaClients } from "./clients/saga-clients.js";
import { ExtractionReviewSaga } from "./service/orchestrators/extraction-review.saga.js";
import { ScoreTransactionSaga } from "./service/orchestrators/score-transaction.saga.js";
import { InternalServiceClient, registryAccess } from "@aegispulse/ts-platform/http-client";
import { TenantSettingsCache } from "@aegispulse/ts-platform/tenant-settings";

async function main(): Promise<void> {
  const config = loadConfig(configSchema);
  const version = buildVersion();
  const telemetry = startTelemetry({
    serviceName: `aegispulse-${SERVICE}`,
    serviceVersion: version,
    env: config.AEGIS_ENV,
    serviceNamespace: config.OTEL_SERVICE_NAMESPACE,
  });
  const logger = createLogger({ service: SERVICE, version, env: config.AEGIS_ENV, level: config.LOG_LEVEL });
  const health = new HealthRegistry();
  const lifecycle = new Lifecycle({ logger, health }).install();

  const amqp = createAmqpClient({
    url: config.AMQP_URL,
    service: `aegispulse-${SERVICE}`,
    logger,
    consumes: [
      "orchestrator.txn.q",
      "orchestrator.correlation.q",
      "orchestrator.correlation-request.q",
      "orchestrator.review.q",
      "orchestrator.notify.q",
    ],
    // Publishes nothing: the saga calls services; retry/DLX grants come with `consumes` (ADR-0018 least privilege).
    defaultPrefetch: config.AMQP_PREFETCH_DEFAULT,
  });
  await connectWithRetry("rabbitmq", () => amqp.init(), { logger });
  health.addCheck("rabbitmq", amqpReadyCheck(amqp));
  lifecycle.onShutdown("consumers", "rabbitmq", () => amqp.close({ drainTimeoutMs: 20_000 }));

  // SERVICE token for every callee (svc-orchestrator act[], §5.7.4); per-call timeouts and breakers per §6.5.
  const { tokens, registry } = registryAccess(config, 1_000);
  const scoring = new InternalServiceClient("riskScoring", {
    name: "risk-scoring",
    baseUrl: config.RISK_SCORING_URL,
    timeoutMs: 2_000, // FR-TXN-03
    serviceToken: tokens.token,
  });
  const events = new InternalServiceClient("events", {
    name: "events",
    baseUrl: config.EVENTS_URL,
    timeoutMs: 3_000, // FR-COR-01: searchEventsForEntities
    serviceToken: tokens.token,
  });
  const cases = new InternalServiceClient("cases", {
    name: "cases",
    baseUrl: config.CASES_URL,
    timeoutMs: 3_000,
    serviceToken: tokens.token,
  });
  lifecycle.onShutdown("pools", "clients", async () => {
    await Promise.all([registry.close(), tokens.close(), scoring.close(), cases.close(), events.close()]);
  });
  const clients = new SagaClients(TenantSettingsCache.forRegistry(registry), registry, scoring, cases, events);
  consumeTransactions(amqp, logger, new ScoreTransactionSaga(clients, logger));
  consumeExtractionReviews(amqp, logger, new ExtractionReviewSaga(clients, logger));
  const truncated = getMeter().createCounter("aegispulse_correlation_truncated_total", {
    description: "Entities or cases left out of a correlation by the fan-out bounds (FR-COR-03)",
  });
  consumeCorrelationRequests(
    amqp,
    logger,
    new CaseCorrelationSaga(clients, logger, (count) => truncated.add(count, { saga: "case-correlation" })),
  );
  consumeClassifiedSignals(
    amqp,
    logger,
    new ClassifiedSignalSaga(clients, logger, (what, count) =>
      truncated.add(count, { saga: "classified-signal", what }),
    ),
  );
  const pushTo = pushTarget(config);
  logger.info({ enabled: pushTo !== undefined, topic: config.NTFY_TOPIC }, "notification dispatch");
  consumeNotifications(
    amqp,
    logger,
    new NotificationDispatch({
      push: pushTo === undefined ? undefined : new NtfyClient(pushTo),
      names: clients,
      consoleUrl: config.PUBLIC_CONSOLE_URL,
      logger,
    }),
  );

  const app = createHttpServer({ logger });
  registerHealthRoutes(app, health);
  await app.listen({ host: "0.0.0.0", port: PORT });
  lifecycle
    .onShutdown("http", "fastify", () => app.close())
    .onShutdown("telemetry", "otel", () => telemetry.shutdown());
  tokens.warm();
  health.markRunning();
  logger.info({ port: PORT }, "orchestrator ready");
}

/** The push service of this environment, or `undefined` when none is configured (the placeholder host counts as none). */
function pushTarget(config: Config): { url: string; topic: string; token: string | undefined } | undefined {
  if (config.NTFY_URL === undefined || new URL(config.NTFY_URL).hostname.endsWith(".invalid")) return undefined;
  return { url: config.NTFY_URL, topic: config.NTFY_TOPIC, token: config.NTFY_TOKEN };
}

main().catch((error: unknown) => {
  // Config problems are listed key by key (never values); anything else is a startup failure.
  const detail = error instanceof ConfigError ? { issues: error.issues } : { err: String(error) };
  process.stderr.write(`${JSON.stringify({ level: "fatal", service: SERVICE, msg: "startup failed", ...detail })}\n`);
  process.exit(1);
});
