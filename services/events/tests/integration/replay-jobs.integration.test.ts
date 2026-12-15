// FR-RPL-01 / FR-RPL-04 against a real MongoDB 8 replica set: replay jobs created, counted (dry run), read and
// cancelled, per tenant.
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { Writable } from "node:stream";
import { MongoClient, type Db } from "mongodb";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { UserPrincipal } from "@aegispulse/ts-platform/auth";
import { createLogger } from "@aegispulse/ts-platform/logging";
import { startMongo, type MongoEnv } from "../../../../packages/ts-platform/tests/integration/env.js";
import type { CanonicalEnvelope } from "@aegispulse/contracts/generated/ts/envelope.ts";
import { ArchiveRepository } from "../../src/db/archive.repository.js";
import { EventQueryRepository } from "../../src/db/event-query.repository.js";
import { MongoOutboxRepository } from "../../src/db/outbox.repository.js";
import { ArchiveService } from "../../src/service/archive.service.js";
import { ReplayJobRepository } from "../../src/db/replay-job.repository.js";
import { ReplayService } from "../../src/service/replay.service.js";
import { IdempotencyRecordRepository } from "../../src/db/idempotency.repository.js";
import { IdempotentActions } from "../../src/service/idempotent-actions.js";

const logger = createLogger({
  service: "events",
  version: "test",
  env: "local",
  destination: new Writable({ write: (_c, _e, cb) => cb() }),
});
let mongoEnv: MongoEnv;
let mongo: MongoClient;
let db: Db;
let service: ReplayService;
const now = new Date("2026-12-11T12:00:00Z");

const user = (tenantId: string, roles: string[]): UserPrincipal => ({
  kind: "user",
  userId: randomUUID(),
  tenantId,
  tenantSlug: "t",
  roles,
  tokenId: randomUUID(),
});
const code = async (p: Promise<unknown>): Promise<string> => {
  const e = await p.catch((x: unknown) => x);
  return (e as { code?: string }).code ?? "ok";
};

let archive: ArchiveService;
let clock = Date.parse("2026-12-05T00:00:00Z");

/**
 * n events archived through the real ArchiveService. `restricted` puts a card number in the payload, which Stage 1
 * sends to the restricted tier.
 */
async function seed(
  tenantId: string,
  n: number,
  over: { eventType?: string; restricted?: boolean } = {},
): Promise<void> {
  for (let i = 0; i < n; i++) {
    clock += 60_000;
    const eventId = randomUUID();
    const eventType = over.eventType ?? "external.market.alert";
    const env = {
      eventId,
      correlationId: "corr-seed",
      causationId: null,
      tenantId,
      schemaVersion: "1.0.0",
      eventType,
      source: "webhook:demo",
      producer: "aegispulse-ingestion@0000000",
      occurredAt: new Date(clock).toISOString(),
      ingestedAt: new Date(clock + 500).toISOString(),
      idempotencyKey: `k-${eventId}`,
      classification: { sensitivity: "UNCLASSIFIED", status: "INGESTED" },
      payload: { title: "t", ...(over.restricted === true ? { summary: "Paid with card 4111 1111 1111 1111" } : {}) },
    } as unknown as CanonicalEnvelope;
    expect(
      await archive.archiveEvent(env, { exchange: "aegispulse.ingress", routingKey: eventType, replayJob: undefined }),
    ).toBe("archived");
  }
}

const ALERTS = { eventType: "external.market.alert", from: "2026-12-01T00:00:00Z", to: "2026-12-10T00:00:00Z" };

beforeAll(async () => {
  mongoEnv = await startMongo();
  mongo = new MongoClient(mongoEnv.uri);
  await mongo.connect();
  db = mongo.db("aegispulse_events");
  const require = createRequire(import.meta.url);
  await (require("../../src/db/mongo-migrations/20261122000001-baseline.cjs") as { up(db: Db): Promise<void> }).up(db);
  await (
    require("../../src/db/mongo-migrations/20261215000001-idempotency-records.cjs") as { up(db: Db): Promise<void> }
  ).up(db);
  archive = new ArchiveService({
    client: mongo,
    archive: new ArchiveRepository(db),
    outbox: new MongoOutboxRepository(db),
    entities: { resolve: () => Promise.resolve([]) },
    tenants: { retentionDays: () => Promise.resolve(400) },
    version: "abc1234",
    logger,
  });
  service = new ReplayService({
    idempotency: new IdempotentActions(new IdempotencyRecordRepository(db)),
    jobs: new ReplayJobRepository(db),
    archive: new EventQueryRepository(db),
    isReplayable: (q) => q === "orchestrator.correlation.q",
    logger,
    now: () => now,
  });
}, 600_000);

afterAll(async () => {
  await mongo?.close();
  await mongoEnv?.stop();
});

describe("replay jobs (FR-RPL-01, FR-RPL-04)", () => {
  it("FR-RPL-01 a dry run counts both tiers in the tenant and is recorded as done; a real job waits for the runner", async () => {
    const tenant = randomUUID();
    await seed(tenant, 7);
    await seed(tenant, 2, { restricted: true });
    await seed(tenant, 3, { eventType: "external.ipo.filed" });
    await seed(randomUUID(), 5); // another tenant's
    expect(await db.collection("events_restricted_audit").countDocuments({ tenantId: tenant })).toBe(2);
    const admin = user(tenant, ["TENANT_ADMIN"]);
    const dry = await service.create(admin, undefined, {
      filter: ALERTS,
      target: "ORIGINAL_ROUTE",
      reason: "Backfill after the consumer fix",
      dryRun: true,
      maxEvents: 10_000,
    });
    expect(dry.matchedCount).toBe(9);
    expect(await service.get(admin, undefined, dry.jobId)).toMatchObject({
      tenantId: tenant,
      status: "COMPLETED",
      dryRun: true,
      matchedCount: 9,
      publishedCount: 0,
      requestedBy: `user:${admin.userId}`,
      generation: Math.floor(now.getTime() / 1000),
    });
    // maxEvents caps the count; a correlation filter needs no window.
    const capped = await service.create(admin, undefined, {
      filter: { correlationId: "corr-seed" },
      target: "QUEUE:orchestrator.correlation.q",
      reason: "Re-run the signal saga for one chain",
      dryRun: true,
      maxEvents: 4,
    });
    expect(capped.matchedCount).toBe(4);
    const real = await service.create(admin, undefined, {
      filter: ALERTS,
      target: "ORIGINAL_ROUTE",
      reason: "Backfill after the consumer fix",
      maxEvents: 100,
    });
    expect(real).toEqual({ jobId: real.jobId });
    expect(await service.get(admin, undefined, real.jobId)).toMatchObject({ status: "PENDING", matchedCount: 9 });
  });

  it("FR-RPL-01 invalid filters and targets are 422 with their own codes; nothing is recorded", async () => {
    const tenant = randomUUID();
    const admin = user(tenant, ["TENANT_ADMIN"]);
    const base = { target: "ORIGINAL_ROUTE", reason: "A reason long enough", maxEvents: 10 };
    expect(await code(service.create(admin, undefined, { ...base, filter: {} }))).toBe("REPLAY_FILTER_INVALID");
    expect(
      await code(
        service.create(admin, undefined, {
          ...base,
          filter: { from: "2026-11-01T00:00:00Z", to: "2026-12-10T00:00:00Z" },
        }),
      ),
    ).toBe("REPLAY_FILTER_INVALID");
    expect(
      await code(service.create(admin, undefined, { ...base, filter: ALERTS, target: "QUEUE:events.archive.q" })),
    ).toBe("REPLAY_TARGET_NOT_ALLOWED");
    expect(await code(service.create(admin, undefined, { ...base, filter: ALERTS, reason: "too short " }))).toBe(
      "VALIDATION_ERROR",
    );
    expect(await db.collection("replay_jobs").countDocuments({ tenantId: tenant })).toBe(0);
  });

  it("FR-RPL-01 who may: TENANT_ADMIN for its own tenant, PLATFORM_ADMIN naming the tenant; nobody else", async () => {
    const a = randomUUID();
    const b = randomUUID();
    const job = await service.create(user(a, ["TENANT_ADMIN"]), undefined, {
      filter: ALERTS,
      target: "ORIGINAL_ROUTE",
      reason: "A reason long enough",
      maxEvents: 10,
    });
    // Tenant B's admin cannot read, cancel, or replay tenant A.
    expect(await code(service.get(user(b, ["TENANT_ADMIN"]), undefined, job.jobId))).toBe("NOT_FOUND");
    expect(await code(service.cancel(user(b, ["TENANT_ADMIN"]), undefined, job.jobId))).toBe("NOT_FOUND");
    expect(await code(service.get(user(b, ["TENANT_ADMIN"]), a, job.jobId))).toBe("FORBIDDEN");
    for (const role of ["ANALYST", "COMPLIANCE_AUDITOR", "VIEWER"]) {
      expect(await code(service.get(user(a, [role]), undefined, job.jobId)), role).toBe("FORBIDDEN");
    }
    // The platform admin names the tenant.
    const pa = user("00000000-0000-0000-0000-000000000001", ["PLATFORM_ADMIN"]);
    expect((await service.get(pa, a, job.jobId)).jobId).toBe(job.jobId);
    expect(await code(service.get(pa, undefined, job.jobId))).toBe("FORBIDDEN");
    const byPa = await service.create(pa, b, {
      filter: ALERTS,
      target: "ORIGINAL_ROUTE",
      reason: "Platform-run backfill",
      maxEvents: 10,
    });
    expect((await service.get(user(b, ["TENANT_ADMIN"]), undefined, byPa.jobId)).tenantId).toBe(b);
  });

  it("FR-RPL-04 cancel: a PENDING job ends at once, a RUNNING one is asked to stop, an ended one cannot be", async () => {
    const tenant = randomUUID();
    const admin = user(tenant, ["TENANT_ADMIN"]);
    const create = (): Promise<{ jobId: string }> =>
      service.create(admin, undefined, {
        filter: ALERTS,
        target: "ORIGINAL_ROUTE",
        reason: "A reason long enough",
        maxEvents: 10,
      });
    const pending = await create();
    expect(await service.cancel(admin, undefined, pending.jobId)).toMatchObject({
      status: "CANCELLED",
      finishedAt: now,
    });
    expect(await code(service.cancel(admin, undefined, pending.jobId))).toBe("CONFLICT");
    const running = await create();
    await db.collection("replay_jobs").updateOne({ jobId: running.jobId }, { $set: { status: "RUNNING" } });
    expect(await service.cancel(admin, undefined, running.jobId)).toMatchObject({
      status: "RUNNING",
      cancelRequested: true,
    });
  });

  it("§3 Idempotency-Key: a repeat (also concurrent) gets the first job; another body is 409; a failed first try stores nothing", async () => {
    const tenant = randomUUID();
    await seed(tenant, 3);
    const admin = user(tenant, ["TENANT_ADMIN"]);
    const input = {
      filter: ALERTS,
      target: "ORIGINAL_ROUTE",
      reason: "Backfill after the consumer fix",
      dryRun: false,
      maxEvents: 100,
    };
    const key = `replay-${randomUUID()}`;
    const [a, b] = await Promise.all([
      service.create(admin, undefined, input, key),
      service.create(admin, undefined, input, key),
    ]);
    const c = await service.create(admin, undefined, input, key);
    expect(b.jobId).toBe(a.jobId);
    expect(c).toEqual(a);
    expect(await db.collection("replay_jobs").countDocuments({ tenantId: tenant })).toBe(1);
    expect(await code(service.create(admin, undefined, { ...input, maxEvents: 50 }, key))).toBe(
      "IDEMPOTENCY_KEY_REUSED",
    );
    // The same key in another tenant is another request.
    const other = randomUUID();
    const elsewhere = await service.create(user(other, ["TENANT_ADMIN"]), undefined, input, key);
    expect(elsewhere.jobId).not.toBe(a.jobId);
    // A stored answer is never handed to a caller who may not make the request.
    expect(await code(service.create(user(tenant, ["ANALYST"]), undefined, input, key))).toBe("FORBIDDEN");

    const fresh = `replay-${randomUUID()}`;
    expect(await code(service.create(admin, undefined, { ...input, reason: "too short " }, fresh))).toBe(
      "VALIDATION_ERROR",
    );
    expect(await db.collection("idempotency_records").countDocuments({ key: fresh })).toBe(0);
    const ok = await service.create(admin, undefined, input, fresh);
    expect(ok.jobId).not.toBe(a.jobId);

    const cancelled = await service.cancel(admin, undefined, a.jobId, `cancel-${a.jobId}`);
    expect(await service.cancel(admin, undefined, a.jobId, `cancel-${a.jobId}`)).toEqual(cancelled);
    expect(cancelled.status).toBe("CANCELLED");
  });
});
