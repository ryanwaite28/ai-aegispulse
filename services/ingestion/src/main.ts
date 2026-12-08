// ingestion composition root: config → telemetry → logs → owned clients → probes → outbox relay → HTTP routes.
// No business logic here: services own it; adapters only parse and dispatch.
import { AmqpPublisher, amqpReadyCheck, createAmqpClient } from "@aegispulse/ts-platform/amqp";
import { JwtVerifier } from "@aegispulse/ts-platform/auth";
import { InternalServiceClient, registryAccess } from "@aegispulse/ts-platform/http-client";
import { TenantSettingsCache } from "@aegispulse/ts-platform/tenant-settings";
import { buildVersion } from "@aegispulse/ts-platform/build-info";
import { ConfigError, loadConfig } from "@aegispulse/ts-platform/config";
import {
  connectWithRetry,
  HealthRegistry,
  Lifecycle,
  flywaySchemaVersionCheck,
  postgresPingCheck,
} from "@aegispulse/ts-platform/health";
import { createHttpServer, registerHealthRoutes } from "@aegispulse/ts-platform/http";
import { createLogger } from "@aegispulse/ts-platform/logging";
import { IdempotencyRepository } from "@aegispulse/ts-platform/idempotency";
import { OutboxRelay, OutboxRepository } from "@aegispulse/ts-platform/outbox";
import { startTelemetry } from "@aegispulse/ts-platform/telemetry";
import { consumeDeliveryAttachments } from "./adapters/amqp/attachments.consumer.js";
import { registerMaintenanceRoutes } from "./adapters/http/maintenance.routes.js";
import { registerTransactionRoutes } from "./adapters/http/transactions.routes.js";
import { TransactionRepository } from "./db/transactions.repository.js";
import { TransactionBatchService } from "./service/transaction-batch.service.js";
import { TransactionService } from "./service/transaction.service.js";
import { fxCurrencies } from "./storage/fx-table.js";
import { registerWebhookDeliveryRoutes } from "./adapters/http/webhook-delivery.routes.js";
import { registerConnectorRoutes } from "./adapters/http/connectors.routes.js";
import { registerWebhookSourceRoutes } from "./adapters/http/webhook-sources.routes.js";
import { WebhookMaintenanceRepository } from "./db/webhook-maintenance.repository.js";
import { WebhookDeliveryRepository } from "./db/webhook-deliveries.repository.js";
import { IngestWebhookUseCase } from "./service/orchestrators/ingest-webhook.usecase.js";
import { ProcessDeliveryAttachmentsUseCase } from "./service/orchestrators/process-delivery-attachments.usecase.js";
import { FilesRemoteFiles, S3RawBodyReader } from "./storage/attachments-infra.js";
import { GuardedFeedFetcher } from "./storage/feed-fetcher.js";
import { RedisNonceStore, RegistryTenantStatus, S3RawStore, S3RawSweeper } from "./storage/webhook-infra.js";
import { RunConnectorUseCase } from "./service/orchestrators/run-connector.usecase.js";
import { WebhookMaintenanceService } from "./service/webhook-maintenance.service.js";
import { ConnectorRunRepository } from "./db/connector-runs.repository.js";
import { ConnectorRepository } from "./db/connectors.repository.js";
import { WebhookSourceRepository } from "./db/webhook-sources.repository.js";
import { parseKek } from "./domain/crypto.js";
import { ConnectorService } from "./service/connectors.service.js";
import { WebhookSourceService } from "./service/webhook-source.service.js";
import { configSchema, PORT, SERVICE } from "./config.js";
import { createPostgresPool } from "./db/postgres.js";
import { connectRedis, redisCheck } from "./storage/redis.js";
import { bucketName, createObjectStore, objectStoreCheck } from "./storage/objectstore.js";

async function main(): Promise<void> {
  const config = loadConfig(configSchema);
  const kek = parseKek(config.INGESTION_KEK_BASE64, config.INGESTION_KEK_VERSION); // fails startup if malformed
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

  const pg = createPostgresPool(config, logger);
  await connectWithRetry("postgres", async () => pg.query("SELECT 1"), { logger });
  health.addCheck("postgres", postgresPingCheck(pg)).addCheck("schema", flywaySchemaVersionCheck(pg, "ingestion", "5"));
  lifecycle.onShutdown("pools", "postgres", () => pg.end());
  const redis = await connectWithRetry("redis", () => connectRedis(config), { logger });
  health.addCheck("redis", redisCheck(redis));
  lifecycle.onShutdown("pools", "redis", async () => void (await redis.quit()));
  const s3 = createObjectStore(config);
  health.addCheck("objectstore", objectStoreCheck(s3, config));
  lifecycle.onShutdown("pools", "objectstore", async () => s3.destroy());
  const amqp = createAmqpClient({
    url: config.AMQP_URL,
    service: `aegispulse-${SERVICE}`,
    logger,
    consumes: ["ingestion.attachments.q"],
    publishesTo: ["aegispulse.ingress", "aegispulse.intelligence"],
    defaultPrefetch: config.AMQP_PREFETCH_DEFAULT,
  });
  await connectWithRetry("rabbitmq", () => amqp.init(), { logger });
  health.addCheck("rabbitmq", amqpReadyCheck(amqp));
  lifecycle.onShutdown("consumers", "rabbitmq", () => amqp.close({ drainTimeoutMs: 20_000 }));

  const outbox = new OutboxRepository("ingestion");
  const relay = new OutboxRelay({ pool: pg, repository: outbox, publisher: new AmqpPublisher(amqp), logger });
  relay.start();
  lifecycle.onShutdown("outbox", "relay", () => relay.stop());
  const verifier = new JwtVerifier({
    jwks: new URL("/.well-known/jwks.json", config.REGISTRY_URL),
    issuer: config.JWT_ISSUER,
    audience: config.JWT_AUDIENCE,
  });
  const sources = new WebhookSourceService({
    pool: pg,
    sources: new WebhookSourceRepository(),
    outbox,
    idempotency: new IdempotencyRepository("ingestion"),
    kek,
    version,
    logger,
  });

  const connectors = new ConnectorService({
    pool: pg,
    connectors: new ConnectorRepository(),
    outbox,
    idempotency: new IdempotencyRepository("ingestion"),
    version,
    logger,
  });

  // Registry calls (tenant status, FR-WHK-03) use ingestion's own SERVICE token (§5.7.4 registry.getTenantSettings).
  const { tokens, registry } = registryAccess(config, 1_000);
  lifecycle.onShutdown("pools", "registry", async () => {
    await registry.close();
    await tokens.close();
  });
  const tenantStatus = new RegistryTenantStatus(TenantSettingsCache.forRegistry(registry));
  const ingest = new IngestWebhookUseCase({
    pool: pg,
    deliveries: new WebhookDeliveryRepository(),
    outbox,
    nonces: new RedisNonceStore(redis),
    raw: new S3RawStore(s3, bucketName(config)),
    tenants: tenantStatus,
    kek,
    version,
    logger,
  });

  // FR-WHK-06: attachments are handled after the delivery, from the service's own queue (ADR-0027). The timeout
  // covers the 30 s Files allows itself for one fetch (FR-FILE-11); a repeat is the queue's decision, not the client's.
  const files = new InternalServiceClient("files", {
    name: "files",
    baseUrl: config.FILES_URL,
    timeoutMs: 40_000,
    maxRetries: 0,
    serviceToken: tokens.token,
  });
  lifecycle.onShutdown("pools", "files", () => files.close());
  const attachments = new ProcessDeliveryAttachmentsUseCase({
    pool: pg,
    deliveries: new WebhookDeliveryRepository(),
    raw: new S3RawBodyReader(s3, bucketName(config)),
    files: new FilesRemoteFiles(files),
    logger,
  });

  const connectorRuns = new RunConnectorUseCase({
    pool: pg,
    runs: new ConnectorRunRepository(),
    connectors: new ConnectorRepository(),
    outbox,
    feeds: new GuardedFeedFetcher({ timeoutMs: config.CONNECTOR_FETCH_TIMEOUT_MS }),
    tenants: tenantStatus,
    version,
    logger,
  });
  const maintenance = new WebhookMaintenanceService({
    pool: pg,
    repository: new WebhookMaintenanceRepository(),
    objects: new S3RawSweeper(s3, bucketName(config)),
    logger,
  });

  const app = createHttpServer({ logger });
  registerHealthRoutes(app, health);
  registerWebhookSourceRoutes(app, verifier, sources);
  registerConnectorRoutes(app, verifier, connectors, connectorRuns);
  registerWebhookDeliveryRoutes(app, verifier, ingest);
  registerMaintenanceRoutes(app, verifier, maintenance);
  const transactionDeps = {
    pool: pg,
    transactions: new TransactionRepository(),
    outbox,
    tenants: tenantStatus,
    currencies: fxCurrencies(),
    version,
    logger,
  };
  registerTransactionRoutes(
    app,
    verifier,
    new TransactionService(transactionDeps),
    new TransactionBatchService(transactionDeps),
  );
  consumeDeliveryAttachments(amqp, logger, attachments);
  await app.listen({ host: "0.0.0.0", port: PORT });
  lifecycle
    .onShutdown("http", "fastify", () => app.close())
    .onShutdown("telemetry", "otel", () => telemetry.shutdown());
  tokens.warm();
  health.markRunning();
  logger.info({ port: PORT }, "ingestion ready");
}

main().catch((error: unknown) => {
  // Config problems are listed key by key (never values); anything else is a startup failure.
  const detail = error instanceof ConfigError ? { issues: error.issues } : { err: String(error) };
  process.stderr.write(`${JSON.stringify({ level: "fatal", service: SERVICE, msg: "startup failed", ...detail })}\n`);
  process.exit(1);
});
