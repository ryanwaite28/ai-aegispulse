// Gateway composition root (ADR-0013): NestFactory + FastifyAdapter over the platform Fastify instance, which brings
// request/correlation ids, the 256 KiB body limit and §8.2 envelopes; Nest adds the JWKS guard and controllers.
import "reflect-metadata";
import { NestFactory } from "@nestjs/core";
import { FastifyAdapter, type NestFastifyApplication } from "@nestjs/platform-fastify";
import { JwtVerifier } from "@aegispulse/ts-platform/auth";
import { buildVersion } from "@aegispulse/ts-platform/build-info";
import { ConfigError, loadConfig } from "@aegispulse/ts-platform/config";
import { connectWithRetry, HealthRegistry, Lifecycle } from "@aegispulse/ts-platform/health";
import { createHttpServer } from "@aegispulse/ts-platform/http";
import { createLogger } from "@aegispulse/ts-platform/logging";
import { startTelemetry } from "@aegispulse/ts-platform/telemetry";
import { AppModule } from "./app.module.js";
import { installBodyParsing } from "./common/body-parsing.js";
import { consoleOrigin, installWebSecurity } from "./common/web-security.js";
import { installMethodNotAllowed } from "./common/method-not-allowed.js";
import { CasesClient } from "./clients/cases.client.js";
import { DataIntelClient } from "./clients/data-intel.client.js";
import { EventsClient } from "./clients/events.client.js";
import { FilesClient } from "./clients/files.client.js";
import { IngestionClient } from "./clients/ingestion.client.js";
import { RegistryClient } from "./clients/registry.client.js";
import { configSchema, JSON_BODY_LIMIT, PORT, SERVICE, type Config } from "./config.js";
import { createGatewayFeed } from "./stream/feed.js";
import { StreamHub } from "./stream/streams.js";

export async function createGateway(
  config: Config,
  verifier: JwtVerifier,
  health: HealthRegistry,
  logger: ReturnType<typeof createLogger>,
  registry: RegistryClient = new RegistryClient(config),
  ingestion: IngestionClient = new IngestionClient(config, registry.gatewayToken),
  files: FilesClient = new FilesClient(config),
  events: EventsClient = new EventsClient(config, registry.gatewayToken),
  cases: CasesClient = new CasesClient(config),
  intel: DataIntelClient = new DataIntelClient(config),
  streams: StreamHub = new StreamHub(logger, () => false),
): Promise<NestFastifyApplication> {
  const fastify = createHttpServer({ logger, bodyLimit: JSON_BODY_LIMIT, nestManaged: true });
  installBodyParsing(fastify);
  installWebSecurity(fastify, consoleOrigin(config.PUBLIC_CONSOLE_URL));
  installMethodNotAllowed(fastify);
  const app = await NestFactory.create<NestFastifyApplication>(
    AppModule.register({ config, verifier, health, registry, ingestion, files, events, cases, intel, streams }),
    new FastifyAdapter(fastify as never),
    { logger: false, bodyParser: false },
  );
  await app.init();
  return app;
}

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
  const verifier = new JwtVerifier({
    jwks: new URL("/.well-known/jwks.json", config.REGISTRY_URL),
    issuer: config.JWT_ISSUER,
    audience: config.JWT_AUDIENCE,
  });
  const registry = new RegistryClient(config);
  const ingestion = new IngestionClient(config, registry.gatewayToken);
  const files = new FilesClient(config);
  const events = new EventsClient(config, registry.gatewayToken);
  const cases = new CasesClient(config);
  const intel = new DataIntelClient(config);
  // FR-SSE-01: the per-pod feed; streams are refused (503) while it is not ready.
  let feedReady = (): boolean => false;
  const streams = new StreamHub(logger, () => feedReady());
  const feed = createGatewayFeed(config.AMQP_URL, logger, streams);
  feedReady = feed.ready;
  await connectWithRetry("rabbitmq", () => feed.client.init(), { logger });
  health.addCheck("rabbitmq", async () => {
    if (!feed.ready()) throw new Error(`amqp feed is ${feed.client.state}`);
  });
  const app = await createGateway(
    config,
    verifier,
    health,
    logger,
    registry,
    ingestion,
    files,
    events,
    cases,
    intel,
    streams,
  );
  await app.listen({ host: "0.0.0.0", port: PORT });
  lifecycle
    // NFR-11: end every stream with a shutdown frame first, then stop HTTP, then the feed.
    .onShutdown("http", "sse", () => {
      streams.shutdown();
      return Promise.resolve();
    })
    .onShutdown("http", "nest", () => app.close())
    .onShutdown("consumers", "sse-feed", () => feed.client.close({ drainTimeoutMs: 2_000 }))
    .onShutdown("pools", "registry", () => registry.close())
    .onShutdown("pools", "ingestion", () => ingestion.close())
    .onShutdown("pools", "files", () => files.close())
    .onShutdown("pools", "events", () => events.close())
    .onShutdown("pools", "cases", () => cases.close())
    .onShutdown("pools", "data-intel", () => intel.close())
    .onShutdown("telemetry", "otel", () => telemetry.shutdown());
  health.markRunning();
  logger.info({ port: PORT }, "gateway ready");
}

if (process.argv[1] !== undefined && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  main().catch((error: unknown) => {
    const detail = error instanceof ConfigError ? { issues: error.issues } : { err: String(error) };
    process.stderr.write(`${JSON.stringify({ level: "fatal", service: SERVICE, msg: "startup failed", ...detail })}\n`);
    process.exit(1);
  });
}
