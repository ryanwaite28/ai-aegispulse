// FR-CLS-03, FR-CLS-05, FR-CLS-06 against a real MongoDB 8 replica set: events are archived through ArchiveService
// (Stage 1, pending Stage 2), then scanned through AiScanService (Mongo transaction + outbox). The scanner is a port
// here; its own service has its own suites.
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { Writable } from "node:stream";
import { MongoClient, type Db } from "mongodb";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { CanonicalEnvelope } from "@aegispulse/contracts/generated/ts/envelope.ts";
import type { ServicePrincipal, UserPrincipal } from "@aegispulse/ts-platform/auth";
import { PermanentError, TransientError } from "@aegispulse/ts-platform/errors";
import { createLogger } from "@aegispulse/ts-platform/logging";
import { startMongo, type MongoEnv } from "../../../../packages/ts-platform/tests/integration/env.js";
import { ArchiveRepository, type ArchivedEvent } from "../../src/db/archive.repository.js";
import { MongoOutboxRepository } from "../../src/db/outbox.repository.js";
import type { ScanResult } from "../../src/domain/classification/stage2.js";
import { AiScanService, type ScanRequest } from "../../src/service/ai-scan.service.js";
import { ArchiveService } from "../../src/service/archive.service.js";
import { OverrideService } from "../../src/service/override.service.js";
import { IdempotencyRecordRepository } from "../../src/db/idempotency.repository.js";
import { IdempotentActions } from "../../src/service/idempotent-actions.js";

const logger = createLogger({
  service: "events",
  version: "test",
  env: "local",
  destination: new Writable({ write: (_c, _e, cb) => cb() }),
});
const scheduler: ServicePrincipal = {
  kind: "service",
  clientId: "svc-scheduler-trigger",
  actions: ["events.sweepPendingScans"],
};

let mongoEnv: MongoEnv;
let mongo: MongoClient;
let db: Db;
let repository: ArchiveRepository;
let archive: ArchiveService;
let overrides: OverrideService;
let scans: AiScanService;
let answer: (request: ScanRequest) => ScanResult;
let requests: ScanRequest[] = [];
let clockOffsetMs = 0;

const result = (over: Partial<ScanResult> = {}): ScanResult => ({
  sensitivity: "CONFIDENTIAL",
  categories: ["REGULATORY"],
  severity: "CRITICAL",
  confidence: 0.85,
  classifierVersion: "sensitivity-stub-v0",
  ...over,
});

async function archived(
  tenantId: string,
  payload: Record<string, unknown> = { title: "Consent order", body: "Text with SSN masked upstream." },
  eventType = "external.regulatory.published",
): Promise<string> {
  const eventId = randomUUID();
  await archive.archiveEvent(
    {
      eventId,
      correlationId: `corr-${eventId}`,
      causationId: null,
      tenantId,
      schemaVersion: "1.0.0",
      eventType,
      source: "webhook:demo",
      producer: "aegispulse-ingestion@0000000",
      occurredAt: new Date().toISOString(),
      ingestedAt: new Date().toISOString(),
      idempotencyKey: `k-${eventId}`,
      classification: { sensitivity: "UNCLASSIFIED", status: "INGESTED" },
      payload,
    } as CanonicalEnvelope,
    { exchange: "aegispulse.ingress", routingKey: eventType, replayJob: undefined },
  );
  return eventId;
}

const outboxOf = async (eventId: string, routingKey: string): Promise<Record<string, unknown>[]> =>
  db.collection("outbox").find({ routingKey, "envelope.causationId": eventId }).toArray();
const stored = async (tier: "standard" | "restricted", tenant: string, eventId: string): Promise<ArchivedEvent> => {
  const event = await repository.find(tier, tenant, eventId);
  if (event === null) throw new Error(`not in the ${tier} tier`);
  return event;
};
const scan = (tenantId: string, eventId: string, revision = 1, retriesLeft = 3): Promise<string> =>
  scans.runAiScan({ tenantId, eventId, revision }, { retriesLeft });

beforeAll(async () => {
  mongoEnv = await startMongo();
  mongo = new MongoClient(mongoEnv.uri);
  await mongo.connect();
  db = mongo.db("aegispulse_events");
  const require = createRequire(import.meta.url);
  await (require("../../src/db/mongo-migrations/20261122000001-baseline.cjs") as { up(db: Db): Promise<void> }).up(db);
  repository = new ArchiveRepository(db);
  const common = {
    idempotency: new IdempotentActions(new IdempotencyRecordRepository(db)),
    client: mongo,
    archive: repository,
    outbox: new MongoOutboxRepository(db),
    version: "abc1234",
    logger,
  };
  archive = new ArchiveService({
    ...common,
    entities: { resolve: () => Promise.resolve([]) },
    tenants: { retentionDays: () => Promise.resolve(400) },
  });
  overrides = new OverrideService(common);
  scans = new AiScanService({
    ...common,
    scanner: {
      scan: (request) => {
        requests.push(request);
        try {
          return Promise.resolve(answer(request));
        } catch (error: unknown) {
          return Promise.reject(error instanceof Error ? error : new Error("unexpected"));
        }
      },
    },
    now: () => new Date(Date.now() + clockOffsetMs),
  });
}, 600_000);

afterAll(async () => {
  await mongo?.close();
  await mongoEnv?.stop();
});

describe("Stage 2 scan (FR-CLS-03, FR-CLS-05, FR-CLS-06)", () => {
  it("FR-CLS-05 a confident result patches the event: AI_SCANNED → CLASSIFIED, severity raised, source AI_SCANNER, one classification.finalized; a duplicate result is a no-op", async () => {
    const tenant = randomUUID();
    const eventId = await archived(tenant);
    const before = await stored("standard", tenant, eventId);
    expect([before.status, before.pendingAiScan, before.classification.final_severity]).toEqual([
      "RULE_SCANNED",
      true,
      "MEDIUM",
    ]);
    expect(await outboxOf(eventId, "classification.finalized")).toHaveLength(0);

    requests = [];
    answer = () => result({ categories: ["REGULATORY", "FINANCIAL"] });
    expect(await scan(tenant, eventId)).toBe("classified");

    // FR-CLS-03: the scanner saw text fields of the redacted payload, nothing else.
    expect(requests).toEqual([
      {
        tenantId: tenant,
        eventId,
        revision: 1,
        eventType: "external.regulatory.published",
        fields: { title: "Consent order", body: "Text with SSN masked upstream." },
      },
    ]);
    const after = await stored("standard", tenant, eventId);
    expect(after.classification).toMatchObject({
      sensitivity: "CONFIDENTIAL",
      categories: ["FINANCIAL", "REGULATORY"],
      algorithm_severity: "CRITICAL",
      algorithm_confidence: 0.85,
      final_severity: "CRITICAL",
      classification_source: "AI_SCANNER",
      classifier_version: "sensitivity-stub-v0",
      rule_version: "rules-v1.0.0",
      revision: 2,
    });
    expect([after.status, after.pendingAiScan]).toEqual(["CLASSIFIED", false]);
    expect(after.statusHistory.map((s) => [s.status, s.by])).toEqual([
      ["INGESTED", "aegispulse-ingestion@0000000"],
      ["RULE_SCANNED", "rules-v1.0.0"],
      ["AI_SCANNED", "sensitivity-stub-v0"],
      ["CLASSIFIED", "severity-resolver-v1"],
    ]);
    expect(after.classificationHistory.map((h) => [h.stage, h.severity, h.confidence, h.version])).toEqual([
      ["RULES", "MEDIUM", null, "rules-v1.0.0"],
      ["AI_SCANNER", "CRITICAL", 0.85, "sensitivity-stub-v0"],
    ]);
    const finalized = await outboxOf(eventId, "classification.finalized");
    expect(finalized).toHaveLength(1);
    expect((finalized[0]?.["envelope"] as { payload: Record<string, unknown> }).payload).toMatchObject({
      eventId,
      algorithm_severity: "CRITICAL",
      final_severity: "CRITICAL",
      source: "AI_SCANNER",
      revision: 2,
    });
    // It became CRITICAL: one N-02, with ids and labels only.
    const notices = await outboxOf(eventId, "notification.requested");
    expect(notices.map((n) => (n["envelope"] as { payload: Record<string, unknown> }).payload)).toEqual([
      {
        templateId: "N-02",
        severity: "CRITICAL",
        notificationKey: `N-02:${eventId}`,
        vars: {
          eventId,
          eventType: "external.regulatory.published",
          source: "webhook:demo",
          sensitivity: "CONFIDENTIAL",
          finalSeverity: "CRITICAL",
        },
      },
    ]);

    // The same result again, for the same revision and for the new one: nothing changes, nothing is emitted.
    expect([await scan(tenant, eventId, 1), await scan(tenant, eventId, 2)]).toEqual(["skipped", "skipped"]);
    expect(requests).toHaveLength(1);
    expect(await outboxOf(eventId, "classification.finalized")).toHaveLength(1);
    expect((await stored("standard", tenant, eventId)).classification.revision).toBe(2);
  });

  it("FR-CLS-05 a result of RESTRICTED moves the record to the restricted tier in the same transaction, with a 7-year expiry and N-02", async () => {
    const tenant = randomUUID();
    const eventId = await archived(tenant);
    answer = () => result({ sensitivity: "RESTRICTED", severity: "HIGH", categories: ["MNPI"] });
    expect(await scan(tenant, eventId)).toBe("classified");

    expect(await repository.find("standard", tenant, eventId)).toBeNull();
    const moved = await stored("restricted", tenant, eventId);
    expect(moved.classification).toMatchObject({ sensitivity: "RESTRICTED", final_severity: "HIGH", revision: 2 });
    const years = (moved.expireAt.getTime() - moved.archivedAt.getTime()) / (365 * 86_400_000);
    expect(years).toBeGreaterThan(6.9);
    expect(await outboxOf(eventId, "notification.requested")).toHaveLength(1);
    expect(await outboxOf(eventId, "classification.finalized")).toHaveLength(1);
  });

  it("FR-CLS-05 two results for one revision at the same time: exactly one applies", async () => {
    const tenant = randomUUID();
    const eventId = await archived(tenant);
    answer = () => result({ severity: "HIGH" });
    const outcomes = await Promise.all([scan(tenant, eventId), scan(tenant, eventId), scan(tenant, eventId)]);
    expect(outcomes.filter((o) => o === "classified")).toHaveLength(1);
    expect(outcomes.filter((o) => o === "skipped")).toHaveLength(2);
    expect(await outboxOf(eventId, "classification.finalized")).toHaveLength(1);
    expect((await stored("standard", tenant, eventId)).classificationHistory).toHaveLength(2);
  });

  it("FR-CLS-05 a result below 0.60 is recorded but changes nothing: source RULES, no notification", async () => {
    const tenant = randomUUID();
    const eventId = await archived(tenant);
    answer = () => result({ sensitivity: "RESTRICTED", severity: "CRITICAL", confidence: 0.4 });
    expect(await scan(tenant, eventId)).toBe("classified");
    const after = await stored("standard", tenant, eventId);
    expect(after.classification).toMatchObject({
      sensitivity: "CONFIDENTIAL",
      algorithm_severity: "MEDIUM",
      algorithm_confidence: 0.4,
      final_severity: "MEDIUM",
      classification_source: "RULES",
      classifier_version: "sensitivity-stub-v0",
    });
    expect(after.status).toBe("CLASSIFIED");
    expect(after.classificationHistory).toHaveLength(2);
    expect(await outboxOf(eventId, "notification.requested")).toHaveLength(0);
    expect(await outboxOf(eventId, "classification.finalized")).toHaveLength(1);
  });

  it("FR-CLS-06 scanner down: the event stays RULE_SCANNED with the rule severity and is never dead-lettered; the sweep asks again and the scan heals it", async () => {
    const tenant = randomUUID();
    const eventId = await archived(tenant);
    const down = new TransientError("DEPENDENCY_UNAVAILABLE", "scanner answered 503");
    answer = () => {
      throw down;
    };
    // While the queue still has a retry tier the failure is passed on; on the last delivery it is acknowledged.
    await expect(scan(tenant, eventId, 1, 2)).rejects.toBe(down);
    expect(await scan(tenant, eventId, 1, 0)).toBe("deferred");
    // An open circuit is not worth a retry at all.
    answer = () => {
      throw new TransientError("CIRCUIT_OPEN", "scanner circuit open");
    };
    expect(await scan(tenant, eventId, 1, 3)).toBe("deferred");

    const pending = await stored("standard", tenant, eventId);
    expect([pending.status, pending.pendingAiScan, pending.classification.final_severity]).toEqual([
      "RULE_SCANNED",
      true,
      "MEDIUM",
    ]);
    expect(pending.classification.revision).toBe(1);
    expect(await outboxOf(eventId, "classification.finalized")).toHaveLength(0);
    expect(await outboxOf(eventId, "classification.scan.requested")).toHaveLength(1);

    // The sweep leaves a request alone that is still on its way, and takes it once it is older than two minutes.
    await scans.sweepPendingScans(scheduler);
    expect(await outboxOf(eventId, "classification.scan.requested")).toHaveLength(1);
    clockOffsetMs = 3 * 60_000;
    const run = await scans.sweepPendingScans(scheduler);
    expect(run.processedCount).toBeGreaterThanOrEqual(1);
    const again = await outboxOf(eventId, "classification.scan.requested");
    expect(again).toHaveLength(2);
    expect((again[1]?.["envelope"] as { payload: unknown }).payload).toEqual({ eventId, revision: 1 });
    // Older than 24 h it is no longer asked for.
    clockOffsetMs = 25 * 3_600_000;
    await scans.sweepPendingScans(scheduler);
    expect(await outboxOf(eventId, "classification.scan.requested")).toHaveLength(2);
    clockOffsetMs = 0;

    answer = () => result({ severity: "HIGH" });
    expect(await scan(tenant, eventId)).toBe("classified");
    const healed = await stored("standard", tenant, eventId);
    expect([healed.status, healed.pendingAiScan, healed.classification.final_severity]).toEqual([
      "CLASSIFIED",
      false,
      "HIGH",
    ]);
  });

  it("FR-CLS-06 the sweep is the scheduler's: a user is refused", async () => {
    const analyst: UserPrincipal = {
      kind: "user",
      userId: randomUUID(),
      tenantId: randomUUID(),
      tenantSlug: "t",
      roles: ["PLATFORM_ADMIN"],
      tokenId: randomUUID(),
    };
    await expect(scans.sweepPendingScans(analyst)).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("FR-CLS-05 an event without text, and a request the scanner refuses for good, are finalized with the rule result", async () => {
    const tenant = randomUUID();
    requests = [];
    const noText = await archived(tenant, { amount: "12.00" }, "custom.signal.received");
    expect(await scan(tenant, noText)).toBe("finalized-by-rules");
    expect(requests).toHaveLength(0);

    const refused = await archived(tenant);
    answer = () => {
      throw new PermanentError("VALIDATION_ERROR", "request failed validation");
    };
    expect(await scan(tenant, refused)).toBe("finalized-by-rules");

    for (const eventId of [noText, refused]) {
      const after = await stored("standard", tenant, eventId);
      expect([after.status, after.pendingAiScan, after.classification.classification_source]).toEqual([
        "CLASSIFIED",
        false,
        "RULES",
      ]);
      expect(after.classification.revision).toBe(2);
      expect(after.classificationHistory).toHaveLength(1);
      expect(await outboxOf(eventId, "classification.finalized")).toHaveLength(1);
    }
  });

  it("FR-CLS-05 an analyst override is final: a scan result that arrives afterwards is ignored; another tenant's request finds nothing", async () => {
    const tenant = randomUUID();
    const eventId = await archived(tenant);
    await overrides.overrideClassification(
      { kind: "user", userId: randomUUID(), tenantId: tenant, tenantSlug: "t", roles: ["ANALYST"], tokenId: "x" },
      undefined,
      { eventId, finalSeverity: "LOW", justification: "Duplicate of a reviewed filing; no new market impact." },
    );
    requests = [];
    answer = () => result();
    expect([await scan(tenant, eventId, 1), await scan(tenant, eventId, 2)]).toEqual(["skipped", "skipped"]);
    expect(await scan(randomUUID(), eventId, 2)).toBe("skipped");
    expect(requests).toHaveLength(0);
    const after = await stored("standard", tenant, eventId);
    expect([after.status, after.classification.final_severity]).toEqual(["OVERRIDDEN", "LOW"]);
  });
});
