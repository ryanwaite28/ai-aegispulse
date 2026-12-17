// FR-WHK-02..05 end to end inside ingestion, against real PostgreSQL (svc_ingestion, RLS), Redis (ingestion ACL user),
// SeaweedFS (ingestion's prefix-restricted identity) and RabbitMQ (contract topology, configure-'^$' runtime user).
// Tenant status is a port (the registry call is covered by the compose E2E). FR-WHK-06 runs through the service's own
// queue with the broker user's generated grants; Files is a port here (its guard has its own suites, FR-FILE-11).
import { randomBytes, randomUUID } from "node:crypto";
import { Writable } from "node:stream";
import {
  CreateBucketCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  ListObjectVersionsCommand,
  PutBucketVersioningCommand,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { Redis } from "ioredis";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AmqpPublisher, createAmqpClient, type AegisAmqpClient } from "@aegispulse/ts-platform/amqp";
import type { ServicePrincipal, UserPrincipal } from "@aegispulse/ts-platform/auth";
import { TransientError } from "@aegispulse/ts-platform/errors";
import { IdempotencyRepository } from "@aegispulse/ts-platform/idempotency";
import { createLogger } from "@aegispulse/ts-platform/logging";
import { OutboxRelay, OutboxRepository, withTenantTransaction } from "@aegispulse/ts-platform/outbox";
import {
  bindTestQueue,
  drainQueue,
  startBroker,
  startObjectStore,
  startPostgres,
  startRedis,
  type BrokerEnv,
  type ObjectStoreEnv,
  type PostgresEnv,
  type RedisEnv,
} from "../../../../packages/ts-platform/tests/integration/env.js";
import { consumeDeliveryAttachments } from "../../src/adapters/amqp/attachments.consumer.js";
import { WebhookDeliveryRepository } from "../../src/db/webhook-deliveries.repository.js";
import { WebhookMaintenanceRepository } from "../../src/db/webhook-maintenance.repository.js";
import { rawWebhookKey } from "../../src/domain/raw-objects.js";
import { WebhookSourceRepository } from "../../src/db/webhook-sources.repository.js";
import { parseKek } from "../../src/domain/crypto.js";
import { sign } from "../../src/domain/signature.js";
import { IngestWebhookUseCase, type IngestInput } from "../../src/service/orchestrators/ingest-webhook.usecase.js";
import {
  ProcessDeliveryAttachmentsUseCase,
  type RemoteFileRequest,
} from "../../src/service/orchestrators/process-delivery-attachments.usecase.js";
import { WebhookSourceService } from "../../src/service/webhook-source.service.js";
import { S3RawBodyReader } from "../../src/storage/attachments-infra.js";
import { RedisNonceStore, S3RawStore, S3RawSweeper } from "../../src/storage/webhook-infra.js";
import { WebhookMaintenanceService } from "../../src/service/webhook-maintenance.service.js";

const logger = createLogger({
  service: "ingestion",
  version: "test",
  env: "local",
  destination: new Writable({ write: (_c, _e, cb) => cb() }),
});
const kek = parseKek(randomBytes(32).toString("base64"), 1);
const BUCKET = "aegispulse-local-raw";
const gateway: ServicePrincipal = {
  kind: "service",
  clientId: "svc-gateway",
  actions: ["ingestion.ingestWebhookDelivery"],
};

let db: PostgresEnv;
let broker: BrokerEnv;
let cache: RedisEnv;
let store: ObjectStoreEnv;
let amqp: AegisAmqpClient;
let redis: Redis;
let s3: S3Client;
let sources: WebhookSourceService;
let usecase: IngestWebhookUseCase;
let suspended = new Set<string>();
let nowMs = Date.parse("2026-11-24T12:00:00Z");

const ta = (tenantId: string): UserPrincipal => ({
  kind: "user",
  userId: randomUUID(),
  tenantId,
  tenantSlug: "t",
  roles: ["TENANT_ADMIN"],
  tokenId: randomUUID(),
});
const code = async (p: Promise<unknown>): Promise<string> => {
  const e = await p.catch((x: unknown) => x);
  return (e as { code?: string }).code ?? `no error: ${JSON.stringify(e)}`;
};

function delivery(
  sourceKey: string,
  secret: string,
  body: unknown,
  opts: { deliveryId?: string; ts?: number; rawOverride?: Buffer } = {},
): IngestInput {
  const raw = opts.rawOverride ?? Buffer.from(JSON.stringify(body));
  const ts = opts.ts ?? Math.floor(nowMs / 1000);
  const deliveryId = opts.deliveryId ?? `d-${randomUUID()}`;
  return {
    sourceKey,
    headers: {
      "X-Aegis-Signature": sign(secret, ts, deliveryId, raw),
      "X-Aegis-Timestamp": String(ts),
      "X-Aegis-Delivery-Id": deliveryId,
    },
    rawBodyBase64: raw.toString("base64"),
    receivedAt: new Date(nowMs).toISOString(),
    clientIp: "203.0.113.7",
  };
}

const event = (externalId: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  externalId,
  category: "MARKET_ALERT",
  title: "Unusual volume",
  publishedAt: "2026-11-24T11:59:00Z",
  severity: "HIGH",
  body: "full text that must never reach the broker",
  ...extra,
});

beforeAll(async () => {
  [db, broker, cache, store] = await Promise.all([
    startPostgres("ingestion"),
    startBroker(),
    startRedis("ingestion", "REDIS_PASSWORD_INGESTION"),
    startObjectStore(),
  ]);
  const admin = new S3Client({
    endpoint: store.endpoint,
    region: "us-east-1",
    forcePathStyle: true,
    credentials: {
      accessKeyId: store.secrets["S3_ADMIN_ACCESS_KEY"] ?? "",
      secretAccessKey: store.secrets["S3_ADMIN_SECRET_KEY"] ?? "",
    },
  });
  for (let attempt = 0; ; attempt++) {
    try {
      await admin.send(new CreateBucketCommand({ Bucket: BUCKET }));
      // As the buckets Job does on every environment (deploy/jobs/src/buckets.ts).
      await admin.send(
        new PutBucketVersioningCommand({ Bucket: BUCKET, VersioningConfiguration: { Status: "Enabled" } }),
      );
      break;
    } catch (error: unknown) {
      if (attempt > 30) throw error;
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
  admin.destroy();
  s3 = new S3Client({
    endpoint: store.endpoint,
    region: "us-east-1",
    forcePathStyle: true,
    credentials: {
      accessKeyId: store.secrets["S3_INGESTION_ACCESS_KEY"] ?? "",
      secretAccessKey: store.secrets["S3_INGESTION_SECRET_KEY"] ?? "",
    },
  });
  redis = new Redis(cache.url, { maxRetriesPerRequest: 1 });
  const url = await broker.addRuntimeUser({
    name: "svc_ingestion",
    write: "^(aegispulse\\.dlx|aegispulse\\.ingress|aegispulse\\.intelligence|aegispulse\\.retry)$",
    read: "^ingestion\\..*$",
    topicWrite: { "aegispulse.retry": "^ingestion\\.", "aegispulse.dlx": "^ingestion\\." },
  });
  amqp = createAmqpClient({
    url,
    service: "ingestion-test",
    logger,
    consumes: ["ingestion.attachments.q"],
    publishesTo: ["aegispulse.ingress", "aegispulse.intelligence"],
  });
  await amqp.init();
  const outbox = new OutboxRepository("ingestion");
  sources = new WebhookSourceService({
    pool: db.pool,
    sources: new WebhookSourceRepository(),
    outbox,
    idempotency: new IdempotencyRepository("ingestion"),
    kek,
    version: "abc1234",
    logger,
    now: () => new Date(nowMs),
  });
  usecase = new IngestWebhookUseCase({
    pool: db.pool,
    deliveries: new WebhookDeliveryRepository(),
    outbox,
    nonces: new RedisNonceStore(redis),
    raw: new S3RawStore(s3, BUCKET),
    tenants: { isActive: (t) => Promise.resolve(!suspended.has(t)) },
    kek,
    version: "abc1234",
    logger,
    now: () => nowMs,
  });
}, 900_000);

afterAll(async () => {
  await amqp?.close({ drainTimeoutMs: 1000 });
  redis?.disconnect();
  s3?.destroy();
  await Promise.all([db?.stop(), broker?.stop(), cache?.stop(), store?.stop()]);
});

describe("webhook ingest (FR-WHK-02..05)", () => {
  it("FR-WHK-05 accepted webhook: raw body stored, delivery row, exactly one event on external.# across 3 relay restarts", async () => {
    const tenant = randomUUID();
    const src = await sources.create(ta(tenant), undefined, {
      sourceKey: `ingest-${randomUUID().slice(0, 8)}`,
      displayName: "S",
    });
    const queue = await bindTestQueue(broker.adminUrl, "aegispulse.ingress", "external.#");
    const input = delivery(src.sourceKey, src.signingSecret, event("alert-1"));
    const result = await usecase.execute(gateway, input);
    expect(result.duplicate).toBe(false);
    expect(result.eventId).toMatch(/^[0-9a-f-]{36}$/);

    const relays = Array.from(
      { length: 3 },
      () =>
        new OutboxRelay({
          pool: db.pool,
          repository: new OutboxRepository("ingestion"),
          publisher: new AmqpPublisher(amqp),
          logger,
        }),
    );
    for (const relay of relays) {
      relay.start();
      await relay.runOnce();
      await relay.stop();
    }
    await new Promise((r) => setTimeout(r, 500));
    const messages = (await drainQueue(broker.adminUrl, queue)) as {
      eventId: string;
      eventType: string;
      payload: Record<string, unknown>;
      classification: Record<string, unknown>;
      idempotencyKey: string;
    }[];
    expect(messages).toHaveLength(1);
    const m = messages[0];
    expect(m?.eventId).toBe(result.eventId);
    expect(m?.eventType).toBe("external.market.alert");
    expect(m?.idempotencyKey).toBe(`${src.sourceKey}:alert-1:v1`);
    expect(m?.classification).toMatchObject({ publisher_stated_severity: "HIGH" });
    expect(JSON.stringify(m)).not.toContain("full text that must never reach the broker");

    const stored = await s3.send(new GetObjectCommand({ Bucket: BUCKET, Key: String(m?.payload["rawStorageKey"]) }));
    expect(await stored.Body?.transformToString()).toBe(Buffer.from(input.rawBodyBase64, "base64").toString("utf8"));
    expect(String(m?.payload["rawStorageKey"])).toMatch(
      new RegExp(`^raw/webhooks/${tenant}/2026/11/24/[0-9a-f-]{36}\\.json$`),
    );
  });

  it("FR-WHK-05 same idempotency key → 202 duplicate:true, DUPLICATE row, no second event", async () => {
    const tenant = randomUUID();
    const src = await sources.create(ta(tenant), undefined, {
      sourceKey: `dup-${randomUUID().slice(0, 8)}`,
      displayName: "D",
    });
    const first = await usecase.execute(gateway, delivery(src.sourceKey, src.signingSecret, event("same-1")));
    const second = await usecase.execute(gateway, delivery(src.sourceKey, src.signingSecret, event("same-1")));
    expect(second).toMatchObject({ duplicate: true, eventId: null });
    const v2 = await usecase.execute(
      gateway,
      delivery(src.sourceKey, src.signingSecret, event("same-1", { version: 2 })),
    );
    expect(v2.duplicate).toBe(false); // a new version is a new event
    const outbox = await db.pool.query<{ n: string }>(
      "SELECT count(*) AS n FROM ingestion.outbox_events WHERE envelope->>'tenantId' = $1",
      [tenant],
    );
    expect(Number(outbox.rows[0]?.n)).toBe(2);
    const page = await usecase.listDeliveries(ta(tenant), { sourceId: src.id });
    expect(page.items.map((d) => d.outcome).sort()).toEqual(["ACCEPTED", "ACCEPTED", "DUPLICATE"]);
    expect(JSON.stringify(page)).not.toContain("full text");
    expect(first.eventId).not.toBeNull();
  });

  it("FR-WHK-03 rejections: unknown/disabled source, suspended tenant, bad signature, skew, replay, schema, size", async () => {
    const tenant = randomUUID();
    const src = await sources.create(ta(tenant), undefined, {
      sourceKey: `adv-${randomUUID().slice(0, 8)}`,
      displayName: "A",
    });
    const ok = event("adv-1");
    expect(await code(usecase.execute(gateway, delivery("no-such-source", src.signingSecret, ok)))).toBe(
      "WEBHOOK_SOURCE_NOT_FOUND",
    );
    expect(await code(usecase.execute(gateway, delivery(src.sourceKey, "wrong-secret", ok)))).toBe(
      "WEBHOOK_SIGNATURE_INVALID",
    );
    const truncated = delivery(src.sourceKey, src.signingSecret, ok);
    expect(
      await code(
        usecase.execute(gateway, {
          ...truncated,
          headers: { ...truncated.headers, "X-Aegis-Signature": truncated.headers["X-Aegis-Signature"]?.slice(0, -4) },
        }),
      ),
    ).toBe("WEBHOOK_SIGNATURE_INVALID");
    expect(
      await code(
        usecase.execute(gateway, {
          ...truncated,
          headers: { "X-Aegis-Timestamp": truncated.headers["X-Aegis-Timestamp"] },
        }),
      ),
    ).toBe("WEBHOOK_SIGNATURE_INVALID");
    const ts = Math.floor(nowMs / 1000);
    expect(await code(usecase.execute(gateway, delivery(src.sourceKey, src.signingSecret, ok, { ts: ts - 301 })))).toBe(
      "WEBHOOK_TIMESTAMP_SKEW",
    );
    expect(await code(usecase.execute(gateway, delivery(src.sourceKey, src.signingSecret, ok, { ts: ts + 301 })))).toBe(
      "WEBHOOK_TIMESTAMP_SKEW",
    );
    const replay = delivery(src.sourceKey, src.signingSecret, ok, { deliveryId: "same-delivery" });
    expect((await usecase.execute(gateway, replay)).duplicate).toBe(false);
    expect(await code(usecase.execute(gateway, replay))).toBe("WEBHOOK_REPLAY_DETECTED");
    expect(
      await code(
        usecase.execute(
          gateway,
          delivery(src.sourceKey, src.signingSecret, null, { rawOverride: Buffer.from("{not json") }),
        ),
      ),
    ).toBe("VALIDATION_ERROR");
    expect(
      await code(usecase.execute(gateway, delivery(src.sourceKey, src.signingSecret, { ...ok, category: "NOPE" }))),
    ).toBe("VALIDATION_ERROR");
    expect(
      await code(
        usecase.execute(
          gateway,
          delivery(src.sourceKey, src.signingSecret, null, { rawOverride: Buffer.alloc(1024 * 1024 + 1, 0x20) }),
        ),
      ),
    ).toBe("PAYLOAD_TOO_LARGE");
    suspended.add(tenant);
    expect(await code(usecase.execute(gateway, delivery(src.sourceKey, src.signingSecret, ok)))).toBe(
      "TENANT_SUSPENDED",
    );
    suspended = new Set();
    await sources.update(ta(tenant), undefined, { sourceId: src.id, status: "DISABLED" });
    expect(await code(usecase.execute(gateway, delivery(src.sourceKey, src.signingSecret, ok)))).toBe(
      "WEBHOOK_SOURCE_NOT_FOUND",
    );
    const user = ta(tenant);
    expect(await code(usecase.execute(user, delivery(src.sourceKey, src.signingSecret, ok)))).toBe("FORBIDDEN");
  });

  it("FR-WHK-07 the previous secret verifies for 72 h after a rotation, then stops", async () => {
    const tenant = randomUUID();
    const src = await sources.create(ta(tenant), undefined, {
      sourceKey: `rot-${randomUUID().slice(0, 8)}`,
      displayName: "R",
    });
    const rotated = await sources.rotate(ta(tenant), undefined, src.id);
    expect((await usecase.execute(gateway, delivery(src.sourceKey, src.signingSecret, event("r-1")))).duplicate).toBe(
      false,
    );
    expect(
      (await usecase.execute(gateway, delivery(src.sourceKey, rotated.signingSecret, event("r-2")))).duplicate,
    ).toBe(false);
    const listed = await usecase.listDeliveries(ta(tenant), { sourceId: src.id });
    expect(listed.items.map((d) => d.signatureSlot).sort()).toEqual(["CURRENT", "PREVIOUS"]);
    nowMs += 72 * 3600 * 1000 + 60_000;
    try {
      expect(await code(usecase.execute(gateway, delivery(src.sourceKey, src.signingSecret, event("r-3"))))).toBe(
        "WEBHOOK_SIGNATURE_INVALID",
      );
      expect(
        (await usecase.execute(gateway, delivery(src.sourceKey, rotated.signingSecret, event("r-4")))).duplicate,
      ).toBe(false);
    } finally {
      nowMs = Date.parse("2026-11-24T12:00:00Z");
    }
  });
});

describe("webhook maintenance (FR-WHK-08)", () => {
  const scheduler: ServicePrincipal = {
    kind: "service",
    clientId: "svc-scheduler-trigger",
    actions: ["ingestion.expirePreviousSecrets"],
  };
  let maintenanceNow = new Date();
  const maintenance = (): WebhookMaintenanceService =>
    new WebhookMaintenanceService({
      pool: db.pool,
      repository: new WebhookMaintenanceRepository(),
      objects: new S3RawSweeper(s3, BUCKET),
      logger,
      now: () => maintenanceNow,
    });
  const slots = (tenant: string, sourceId: string): Promise<string[]> =>
    withTenantTransaction(db.pool, tenant, async (tx) =>
      (
        await tx.query<{ slot: string }>(
          "SELECT slot FROM ingestion.webhook_secrets WHERE source_id = $1 ORDER BY slot",
          [sourceId],
        )
      ).rows.map((r) => r.slot),
    );
  const exists = (key: string): Promise<boolean> =>
    s3.send(new HeadObjectCommand({ Bucket: BUCKET, Key: key })).then(
      () => true,
      () => false,
    );

  it("FR-WHK-08 expires PREVIOUS secrets only after 72 h (controlled clock) and never CURRENT", async () => {
    const tenant = randomUUID();
    const src = await sources.create(ta(tenant), undefined, {
      sourceKey: `exp-${randomUUID().slice(0, 8)}`,
      displayName: "E",
    });
    await sources.rotate(ta(tenant), undefined, src.id); // PREVIOUS expires at nowMs + 72 h
    maintenanceNow = new Date(nowMs + 71 * 3600 * 1000);
    await maintenance().expirePreviousSecrets(scheduler);
    expect(await slots(tenant, src.id)).toEqual(["CURRENT", "PREVIOUS"]);
    maintenanceNow = new Date(nowMs + 72 * 3600 * 1000 + 1000);
    const run = await maintenance().expirePreviousSecrets(scheduler);
    expect(run.processedCount).toBeGreaterThanOrEqual(1);
    expect(Date.parse(run.finishedAt)).toBeGreaterThanOrEqual(Date.parse(run.startedAt));
    expect(await slots(tenant, src.id)).toEqual(["CURRENT"]);
    expect(await code(maintenance().expirePreviousSecrets(ta(tenant)))).toBe("FORBIDDEN"); // user tokens never
  });

  it("FR-WHK-08 deletes orphan raw objects older than 1 h and keeps referenced, young and foreign-shaped ones", async () => {
    const realNow = Date.now();
    nowMs = realNow; // objects get real LastModified times; key days follow the same clock
    try {
      const tenant = randomUUID();
      const src = await sources.create(ta(tenant), undefined, {
        sourceKey: `swp-${randomUUID().slice(0, 8)}`,
        displayName: "S",
      });
      await usecase.execute(gateway, delivery(src.sourceKey, src.signingSecret, event(`swp-${randomUUID()}`)));
      const referenced = await withTenantTransaction(db.pool, tenant, async (tx) => {
        const r = await tx.query<{ k: string }>("SELECT raw_storage_key AS k FROM ingestion.webhook_deliveries");
        return r.rows[0]?.k ?? "";
      });
      expect(referenced).toMatch(/^raw\/webhooks\//);
      const orphan = rawWebhookKey(tenant, new Date(realNow), randomUUID()); // PUT succeeded, TX never committed
      const foreign = `raw/webhooks/${tenant}/${new Date(realNow).toISOString().slice(0, 10).replaceAll("-", "/")}/notes.txt`;
      for (const key of [orphan, foreign]) {
        await s3.send(new PutObjectCommand({ Bucket: BUCKET, Key: key, Body: "{}" }));
      }

      maintenanceNow = new Date(realNow + 30 * 60 * 1000); // 30 min later: everything is still young
      await maintenance().expirePreviousSecrets(scheduler);
      expect(await exists(orphan)).toBe(true);

      maintenanceNow = new Date(realNow + 2 * 3600 * 1000);
      const run = await maintenance().expirePreviousSecrets(scheduler);
      expect(run.processedCount).toBeGreaterThanOrEqual(1);
      expect(await exists(orphan)).toBe(false);
      const left = await s3.send(new ListObjectVersionsCommand({ Bucket: BUCKET, Prefix: orphan }));
      expect(left.Versions ?? [], "no stored version stays behind").toEqual([]);
      expect(await exists(referenced)).toBe(true);
      expect(await exists(foreign)).toBe(true);
      await maintenance().expirePreviousSecrets(scheduler); // idempotent re-run
      expect(await exists(referenced)).toBe(true);
    } finally {
      nowMs = Date.parse("2026-11-24T12:00:00Z");
    }
  });

  it("FR-WHK-06 attachments are handled from the service's own queue: an allowlisted host is requested from Files, another is noted attachment_rejected, a Files outage is retried, and another tenant sees nothing", async () => {
    const tenant = randomUUID();
    const src = await sources.create(ta(tenant), undefined, {
      sourceKey: `attach-${randomUUID().slice(0, 8)}`,
      displayName: "S",
      allowedAttachmentHosts: ["files.example.org"],
    });
    const requests: RemoteFileRequest[] = [];
    const attachments = new ProcessDeliveryAttachmentsUseCase({
      pool: db.pool,
      deliveries: new WebhookDeliveryRepository(),
      raw: new S3RawBodyReader(s3, BUCKET),
      files: {
        register: (request) => {
          requests.push(request);
          // The first answer is an outage: the message must come back through ingestion.attachments.q.retry.5s.
          if (requests.length === 1) return Promise.reject(new TransientError("DEPENDENCY_UNAVAILABLE", "files down"));
          return Promise.resolve({ fileId: "0193f0a0-0000-7000-8000-00000000f11e" });
        },
      },
      logger,
    });
    const subscription = consumeDeliveryAttachments(amqp, logger, attachments);
    const input = delivery(
      src.sourceKey,
      src.signingSecret,
      event("with-attachments", {
        attachments: [
          { url: "https://files.example.org/r/q3.pdf?sig=s3cr3t", filename: "q3.pdf", contentType: "application/pdf" },
          { url: "https://evil.example.net/x.pdf", filename: "x.pdf", contentType: "application/pdf" },
        ],
      }),
    );
    const started = Date.now();
    await usecase.execute(gateway, input);
    const relay = new OutboxRelay({
      pool: db.pool,
      repository: new OutboxRepository("ingestion"),
      publisher: new AmqpPublisher(amqp),
      logger,
    });
    relay.start();
    await relay.runOnce();
    await relay.stop();

    const row = async (): Promise<{ id: string; raw_storage_key: string; attachment_notes: unknown[] }> => {
      const r = await withTenantTransaction(db.pool, tenant, (tx) =>
        tx.query<{ id: string; raw_storage_key: string; attachment_notes: unknown[] }>(
          "SELECT id, raw_storage_key, attachment_notes FROM ingestion.webhook_deliveries WHERE source_id = $1",
          [src.id],
        ),
      );
      const first = r.rows[0];
      if (first === undefined) throw new Error("no delivery row");
      return first;
    };
    let stored = await row();
    for (let i = 0; i < 120 && stored.attachment_notes.length < 2; i++) {
      await new Promise((r) => setTimeout(r, 250));
      stored = await row();
    }
    subscription.unsubscribe();

    expect(stored.attachment_notes).toEqual([
      {
        index: 0,
        host: "files.example.org",
        filename: "q3.pdf",
        status: "registered",
        fileId: "0193f0a0-0000-7000-8000-00000000f11e",
      },
      {
        index: 1,
        host: "evil.example.net",
        filename: "x.pdf",
        status: "attachment_rejected",
        reason: "HOST_NOT_ALLOWED",
      },
    ]);
    expect(Date.now() - started).toBeGreaterThan(4_500); // it waited in the 5 s retry queue
    expect(requests).toHaveLength(2); // the outage and the retry; the other host was never requested
    expect(new Set(requests.map((r) => r.idempotencyKey))).toEqual(new Set([`attachment:${stored.id}:0`]));
    expect(requests[1]).toMatchObject({ tenantId: tenant, allowedHosts: ["files.example.org"], filename: "q3.pdf" });

    // Redelivery after completion asks for nothing; another tenant cannot reach the delivery by its key (RLS).
    const again = await attachments.process({ tenantId: tenant, rawStorageKey: stored.raw_storage_key });
    const foreign = await attachments.process({ tenantId: randomUUID(), rawStorageKey: stored.raw_storage_key });
    expect([again.outcome, foreign.outcome]).toEqual(["ALREADY_DONE", "NO_DELIVERY"]);
    expect(requests).toHaveLength(2);
  }, 90_000);

  it("FR-WHK-08 the ingestion identity may list raw/webhooks/ only", async () => {
    const page = await s3.send(new ListObjectsV2Command({ Bucket: BUCKET, Prefix: "raw/webhooks/" }));
    expect(page.$metadata.httpStatusCode).toBe(200);
    for (const prefix of ["raw/", "raw/files/", ""]) {
      const denied = await s3.send(new ListObjectsV2Command({ Bucket: BUCKET, Prefix: prefix })).then(
        () => "listed",
        (e: unknown) => (e as { name?: string }).name ?? "error",
      );
      expect({ prefix, denied }).toEqual({ prefix, denied: "AccessDenied" });
    }
  });
});
