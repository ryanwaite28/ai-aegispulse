import { hostname } from "node:os";
// events composition root: config → telemetry → logs → owned clients → probes → Mongo outbox relay → consumers → HTTP.
// No business logic here: services own it; adapters only parse and dispatch.
import {
  AmqpPublisher,
  amqpReadyCheck,
  createAmqpClient,
  replayRoute,
  workQueueNames,
} from "@aegispulse/ts-platform/amqp";
import { JwtVerifier } from "@aegispulse/ts-platform/auth";
import { InternalServiceClient, registryAccess } from "@aegispulse/ts-platform/http-client";
import { TenantSettingsCache } from "@aegispulse/ts-platform/tenant-settings";
import { consumeArchive } from "./adapters/amqp/archive.consumer.js";
import { consumeScanRequests } from "./adapters/amqp/classification.consumer.js";
import { consumeDeadLetters } from "./adapters/amqp/deadletter.consumer.js";
import { registerDeadLetterRoutes } from "./adapters/http/dead-letters.routes.js";
import { DeadLetterRepository } from "./db/dead-letter.repository.js";
import { DeadLetterService } from "./service/dead-letter.service.js";
import { TopologyReplayPublisher } from "./storage/dead-letter-replay.js";
import { registerEventRoutes } from "./adapters/http/events.routes.js";
import { registerReplayRoutes } from "./adapters/http/replay.routes.js";
import { IdempotencyRecordRepository } from "./db/idempotency.repository.js";
import { ReplayJobRepository } from "./db/replay-job.repository.js";
import { ReplayService } from "./service/replay.service.js";
import { ReplayRunner } from "./service/replay-runner.js";
import { TopologyReplayRunnerPublisher, topologyBindings } from "./storage/replay-publisher.js";
import { EventQueryRepository } from "./db/event-query.repository.js";
import { EventQueryService } from "./service/event-query.service.js";
import { OverrideService } from "./service/override.service.js";
import { ArchiveRepository } from "./db/archive.repository.js";
import { MongoOutboxRepository } from "./db/outbox.repository.js";
import { AiScanService } from "./service/ai-scan.service.js";
import { ArchiveService } from "./service/archive.service.js";
import { MongoOutboxRelay } from "./storage/mongo-outbox-relay.js";
import { ScannerClient } from "./storage/scanner-client.js";
import { RegistryEntityResolver } from "./storage/entity-resolver.js";
import { RegistryTenantRetention } from "./storage/tenant-retention.js";
import { buildVersion } from "@aegispulse/ts-platform/build-info";
import { ConfigError, loadConfig } from "@aegispulse/ts-platform/config";
import { connectWithRetry, HealthRegistry, Lifecycle } from "@aegispulse/ts-platform/health";
import { createHttpServer, registerHealthRoutes } from "@aegispulse/ts-platform/http";
import { createLogger } from "@aegispulse/ts-platform/logging";
import { startTelemetry } from "@aegispulse/ts-platform/telemetry";
import { configSchema, PORT, SERVICE } from "./config.js";
import { connectMongo, DATABASE, mongoPingCheck, mongoSchemaCheck } from "./db/mongo.js";
import { bucketName, createObjectStore, objectStoreCheck } from "./storage/objectstore.js";
import { registerColdTierRoutes } from "./adapters/http/cold-tier.routes.js";
import { ColdTierService } from "./service/cold-tier.service.js";
import { S3ColdTierStore } from "./storage/cold-tier-store.js";
import { IdempotentActions } from "./service/idempotent-actions.js";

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

  const mongo = await connectWithRetry("mongo", () => connectMongo(config), { logger });
  health.addCheck("mongo", mongoPingCheck(mongo)).addCheck("schema", mongoSchemaCheck(mongo));
  lifecycle.onShutdown("pools", "mongo", () => mongo.close());
  const s3 = createObjectStore(config);
  health.addCheck("objectstore", objectStoreCheck(s3, config));
  lifecycle.onShutdown("pools", "objectstore", async () => s3.destroy());
  const amqp = createAmqpClient({
    url: config.AMQP_URL,
    service: `aegispulse-${SERVICE}`,
    logger,
    consumes: ["events.archive.q", "events.classification.q", "events.deadletter.q"],
    publishesTo: ["aegispulse.enrichment", "aegispulse.intelligence"],
    defaultPrefetch: config.AMQP_PREFETCH_DEFAULT,
  });
  await connectWithRetry("rabbitmq", () => amqp.init(), { logger });
  health.addCheck("rabbitmq", amqpReadyCheck(amqp));
  lifecycle.onShutdown("consumers", "rabbitmq", () => amqp.close({ drainTimeoutMs: 20_000 }));

  const db = mongo.db(DATABASE);
  const outbox = new MongoOutboxRepository(db);
  const relay = new MongoOutboxRelay({ repository: outbox, publisher: new AmqpPublisher(amqp), logger });
  relay.start();
  // FR-RPL-02: replay jobs; any number of replicas, one job per runner, leases in replay_jobs.
  const replayRunner = new ReplayRunner({
    client: mongo,
    jobs: new ReplayJobRepository(db),
    events: new EventQueryRepository(db),
    archive: new ArchiveRepository(db),
    outbox,
    publisher: new TopologyReplayRunnerPublisher(amqp),
    bindings: topologyBindings(),
    owner: `${hostname()}:${String(process.pid)}`,
    version,
    logger,
  });
  replayRunner.start();
  lifecycle.onShutdown("consumers", "replay-runner", () => replayRunner.stop());
  lifecycle.onShutdown("outbox", "relay", () => relay.stop());

  // Registry calls (tenant retentionDays, FR-EVT-03) use events' own SERVICE token (§5.7.4 registry.getTenantSettings).
  const { tokens, registry } = registryAccess(config, 1_000);
  lifecycle.onShutdown("pools", "registry", async () => {
    await registry.close();
    await tokens.close();
  });
  const archive = new ArchiveService({
    client: mongo,
    archive: new ArchiveRepository(db),
    outbox,
    tenants: new RegistryTenantRetention(TenantSettingsCache.forRegistry(registry), logger),
    entities: new RegistryEntityResolver(registry),
    version,
    logger,
  });
  consumeArchive(amqp, logger, archive);
  // Stage 2 (FR-CLS-03): 10 s per scan; the kit's breaker opens at 50% failures over 20 calls for 30 s.
  const scanner = new InternalServiceClient("scanner", {
    name: "scanner",
    baseUrl: config.SCANNER_URL,
    timeoutMs: 10_000,
    serviceToken: tokens.token,
  });
  lifecycle.onShutdown("pools", "scanner", () => scanner.close());
  const scans = new AiScanService({
    client: mongo,
    archive: new ArchiveRepository(db),
    outbox,
    scanner: new ScannerClient(scanner),
    version,
    logger,
  });
  consumeScanRequests(amqp, logger, scans);
  const idempotency = new IdempotentActions(new IdempotencyRecordRepository(db), { logger });
  const deadLetters = new DeadLetterService({
    idempotency,
    client: mongo,
    repo: new DeadLetterRepository(db),
    outbox,
    replay: new TopologyReplayPublisher(amqp),
    version,
    logger,
  });
  deadLetters.primeMetrics(workQueueNames());
  consumeDeadLetters(amqp, logger, deadLetters);

  const app = createHttpServer({ logger });
  registerHealthRoutes(app, health);
  const verifier = new JwtVerifier({
    jwks: new URL("/.well-known/jwks.json", config.REGISTRY_URL),
    issuer: config.JWT_ISSUER,
    audience: config.JWT_AUDIENCE,
  });
  registerColdTierRoutes(
    app,
    verifier,
    new ColdTierService({
      archive: new ArchiveRepository(db),
      store: new S3ColdTierStore(s3, bucketName(config)),
      logger,
    }),
  );
  registerReplayRoutes(
    app,
    verifier,
    new ReplayService({
      idempotency,
      jobs: new ReplayJobRepository(db),
      archive: new EventQueryRepository(db),
      isReplayable: (queue) => replayRoute(queue) !== undefined,
      logger,
    }),
  );
  registerEventRoutes(
    app,
    verifier,
    new EventQueryService(new EventQueryRepository(db)),
    new OverrideService({ idempotency, client: mongo, archive: new ArchiveRepository(db), outbox, version, logger }),
    scans,
  );
  registerDeadLetterRoutes(app, verifier, deadLetters);
  await app.listen({ host: "0.0.0.0", port: PORT });
  lifecycle
    .onShutdown("http", "fastify", () => app.close())
    .onShutdown("telemetry", "otel", () => telemetry.shutdown());
  tokens.warm();
  health.markRunning();
  logger.info({ port: PORT }, "events ready");
}

main().catch((error: unknown) => {
  // Config problems are listed key by key (never values); anything else is a startup failure.
  const detail = error instanceof ConfigError ? { issues: error.issues } : { err: String(error) };
  process.stderr.write(`${JSON.stringify({ level: "fatal", service: SERVICE, msg: "startup failed", ...detail })}\n`);
  process.exit(1);
});
