// NFR-07: aegispulse_archive_writes_total{outcome} and aegispulse_classification_stage_total{stage,source} from the
// archive action. The meter provider is installed after the module is imported, as in main().
import { randomUUID } from "node:crypto";
import { Writable } from "node:stream";
import { metrics } from "@opentelemetry/api";
import {
  AggregationTemporality,
  InMemoryMetricExporter,
  MeterProvider,
  PeriodicExportingMetricReader,
} from "@opentelemetry/sdk-metrics";
import { afterAll, describe, expect, it } from "vitest";
import type { CanonicalEnvelope } from "@aegispulse/contracts/generated/ts/envelope.ts";
import { createLogger } from "@aegispulse/ts-platform/logging";
import type { MongoClient } from "mongodb";
import type { ArchiveRepository } from "../db/archive.repository.js";
import type { MongoOutboxRepository } from "../db/outbox.repository.js";
import { ArchiveService } from "./archive.service.js";

const exporter = new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE);
const reader = new PeriodicExportingMetricReader({ exporter, exportIntervalMillis: 3_600_000 });
const provider = new MeterProvider({ readers: [reader] });
metrics.setGlobalMeterProvider(provider);

afterAll(async () => {
  await provider.shutdown();
  metrics.disable();
});

function envelope(): CanonicalEnvelope {
  const eventId = randomUUID();
  return {
    eventId,
    correlationId: `corr-${randomUUID()}`,
    causationId: null,
    tenantId: randomUUID(),
    schemaVersion: "1.0.0",
    eventType: "external.market.alert",
    source: "webhook:demo-market-feed",
    producer: "aegispulse-ingestion@0000000",
    occurredAt: "2026-11-24T11:59:00Z",
    ingestedAt: "2026-11-24T12:00:00.000Z",
    idempotencyKey: `demo-market-feed:${eventId}:v1`,
    classification: { sensitivity: "UNCLASSIFIED", status: "INGESTED", classification_source: "PRODUCER" },
    payload: { externalId: eventId, category: "MARKET_ALERT", title: "Unusual volume" },
  } as unknown as CanonicalEnvelope;
}

/** insert answers: true = inserted, false = already archived, an Error = the write failed. */
function service(insert: () => Promise<boolean>): ArchiveService {
  const session = { withTransaction: <T>(work: () => Promise<T>): Promise<T> => work() };
  return new ArchiveService({
    client: {
      withSession: <T>(work: (s: typeof session) => Promise<T>): Promise<T> => work(session),
    } as unknown as MongoClient,
    archive: { insert, recordReplay: () => Promise.resolve(true) } as unknown as ArchiveRepository,
    outbox: { enqueue: () => Promise.resolve() } as unknown as MongoOutboxRepository,
    tenants: { retentionDays: () => Promise.resolve(400) },
    entities: { resolve: () => Promise.resolve([]) },
    version: "test",
    logger: createLogger({
      service: "events",
      version: "t",
      env: "local",
      destination: new Writable({ write: (_c, _e, cb) => cb() }),
    }),
  });
}

const delivery = { exchange: "aegispulse.ingress", routingKey: "external.market.alert", replayJob: undefined };

async function points(name: string): Promise<{ attrs: unknown; value: unknown }[]> {
  await reader.forceFlush();
  const last = exporter.getMetrics().at(-1);
  return (last?.scopeMetrics ?? [])
    .flatMap((s) => s.metrics)
    .filter((m) => m.descriptor.name === name)
    .flatMap((m) => m.dataPoints as readonly { attributes: unknown; value: unknown }[])
    .map((p) => ({ attrs: p.attributes, value: p.value }));
}

describe("archive metrics (NFR-07, FR-EVT-01)", () => {
  it("counts every archive delivery by outcome, failures included, and the rule stage once per new record", async () => {
    await service(() => Promise.resolve(true)).archiveEvent(envelope(), delivery);
    await service(() => Promise.resolve(true)).archiveEvent(envelope(), delivery);
    await service(() => Promise.resolve(false)).archiveEvent(envelope(), delivery);
    await service(() => Promise.resolve(true)).archiveEvent(envelope(), { ...delivery, replayJob: "job-1" });
    await expect(
      service(() => Promise.reject(new Error("write concern"))).archiveEvent(envelope(), delivery),
    ).rejects.toThrow("write concern");

    expect(await points("aegispulse_archive_writes_total")).toEqual(
      expect.arrayContaining([
        { attrs: { outcome: "archived" }, value: 2 },
        { attrs: { outcome: "duplicate" }, value: 1 },
        { attrs: { outcome: "replay" }, value: 1 },
        { attrs: { outcome: "failed" }, value: 1 },
      ]),
    );
    expect(await points("aegispulse_classification_stage_total")).toEqual([
      { attrs: { stage: "RULES", source: "RULES" }, value: 2 },
    ]);
  });
});
