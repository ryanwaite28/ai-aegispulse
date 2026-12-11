// FR-EVT-07 part 2 against a real MongoDB 8 replica set and the S3-compatible object store (SeaweedFS, with the
// events identity of the compose configuration): events nearing expiry are exported to Parquet and marked ARCHIVED.
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { Writable } from "node:stream";
import { CreateBucketCommand, GetObjectCommand, ListObjectsV2Command, S3Client } from "@aws-sdk/client-s3";
import { tableFromIPC } from "apache-arrow";
import { MongoClient, type Db } from "mongodb";
import { readParquet } from "parquet-wasm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { CanonicalEnvelope } from "@aegispulse/contracts/generated/ts/envelope.ts";
import { createLogger } from "@aegispulse/ts-platform/logging";
import {
  startMongo,
  startObjectStore,
  type MongoEnv,
  type ObjectStoreEnv,
} from "../../../../packages/ts-platform/tests/integration/env.js";
import { ArchiveRepository } from "../../src/db/archive.repository.js";
import { MongoOutboxRepository } from "../../src/db/outbox.repository.js";
import { ArchiveService } from "../../src/service/archive.service.js";
import { ColdTierService } from "../../src/service/cold-tier.service.js";
import { S3ColdTierStore } from "../../src/storage/cold-tier-store.js";

const logger = createLogger({
  service: "events",
  version: "test",
  env: "local",
  destination: new Writable({ write: (_c, _e, cb) => cb() }),
});
const BUCKET = "aegispulse-local-archive";
let mongoEnv: MongoEnv;
let store: ObjectStoreEnv;
let mongo: MongoClient;
let db: Db;
let s3: S3Client;
let retention = 30;
let clock = new Date("2026-12-11T12:00:00Z");

const client = (key: string, secret: string): S3Client =>
  new S3Client({
    endpoint: store.endpoint,
    region: "us-east-1",
    forcePathStyle: true,
    credentials: { accessKeyId: store.secrets[key] ?? "", secretAccessKey: store.secrets[secret] ?? "" },
  });

async function seed(
  archive: ArchiveService,
  tenantId: string,
  n: number,
  over: { restricted?: boolean; month?: string } = {},
): Promise<void> {
  const base = Date.parse(`${over.month ?? "2026-12"}-02T00:00:00Z`);
  for (let i = 0; i < n; i++) {
    const eventId = randomUUID();
    const env = {
      eventId,
      correlationId: "corr-cold",
      causationId: null,
      tenantId,
      schemaVersion: "1.0.0",
      eventType: "external.market.alert",
      source: "webhook:demo",
      producer: "aegispulse-ingestion@0000000",
      occurredAt: new Date(base + i * 1000).toISOString(),
      ingestedAt: new Date(base + i * 1000).toISOString(),
      idempotencyKey: `k-${eventId}`,
      classification: { sensitivity: "UNCLASSIFIED", status: "INGESTED" },
      payload: { title: "t", ...(over.restricted === true ? { summary: "card 4111 1111 1111 1111" } : {}) },
    } as unknown as CanonicalEnvelope;
    await archive.archiveEvent(env, {
      exchange: "aegispulse.ingress",
      routingKey: env.eventType,
      replayJob: undefined,
    });
  }
}

async function files(prefix: string): Promise<string[]> {
  const r = await client("S3_ADMIN_ACCESS_KEY", "S3_ADMIN_SECRET_KEY").send(
    new ListObjectsV2Command({ Bucket: BUCKET, Prefix: prefix }),
  );
  return (r.Contents ?? []).map((o) => o.Key ?? "").sort();
}

async function rows(key: string): Promise<Record<string, unknown>[]> {
  const r = await client("S3_ADMIN_ACCESS_KEY", "S3_ADMIN_SECRET_KEY").send(
    new GetObjectCommand({ Bucket: BUCKET, Key: key }),
  );
  const bytes = await r.Body?.transformToByteArray();
  const table = tableFromIPC(readParquet(bytes ?? new Uint8Array()).intoIPCStream());
  return table.toArray().map((row) => (row as { toJSON(): Record<string, unknown> }).toJSON());
}

let archive: ArchiveService;
let coldTier: ColdTierService;

beforeAll(async () => {
  [mongoEnv, store] = await Promise.all([startMongo(), startObjectStore()]);
  mongo = new MongoClient(mongoEnv.uri);
  await mongo.connect();
  db = mongo.db("aegispulse_events");
  const require = createRequire(import.meta.url);
  await (require("../../src/db/mongo-migrations/20261122000001-baseline.cjs") as { up(db: Db): Promise<void> }).up(db);
  await client("S3_ADMIN_ACCESS_KEY", "S3_ADMIN_SECRET_KEY").send(new CreateBucketCommand({ Bucket: BUCKET }));
  s3 = client("S3_EVENTS_ACCESS_KEY", "S3_EVENTS_SECRET_KEY");
  archive = new ArchiveService({
    client: mongo,
    archive: new ArchiveRepository(db),
    outbox: new MongoOutboxRepository(db),
    entities: { resolve: () => Promise.resolve([]) },
    tenants: { retentionDays: () => Promise.resolve(retention) },
    version: "abc1234",
    logger,
    now: () => clock,
  });
  coldTier = new ColdTierService({
    archive: new ArchiveRepository(db),
    store: new S3ColdTierStore(s3, BUCKET),
    logger,
    now: () => clock,
  });
}, 600_000);

afterAll(async () => {
  await mongo?.close();
  await Promise.all([mongoEnv?.stop(), store?.stop()]);
});

const scheduler = { kind: "service", clientId: "svc-scheduler-trigger", actions: [], tokenId: "t" } as never;

describe("cold-tier export (FR-EVT-07 part 2)", () => {
  it("FR-EVT-07 events expiring within 45 days are exported to Parquet per tenant and month, marked ARCHIVED, once", async () => {
    const a = randomUUID();
    const b = randomUUID();
    // Archived with a 30-day retention: they expire within the 45-day horizon.
    retention = 30;
    await seed(archive, a, 120);
    await seed(archive, a, 40, { month: "2026-11" });
    await seed(archive, a, 5, { restricted: true });
    await seed(archive, b, 30);
    // Archived with a year's retention: not yet.
    retention = 365;
    const later = randomUUID();
    await seed(archive, later, 10);
    // Restricted events keep 7 years whatever the tenant setting; give these an expiry inside the horizon.
    await db
      .collection("events_restricted_audit")
      .updateMany({ tenantId: a }, { $set: { expireAt: new Date("2026-12-20T00:00:00Z") } });

    const run = await coldTier.purgeRetention(scheduler);
    expect(run).toMatchObject({ processedCount: 195, failedCount: 0 });

    expect(await files(`archive/${a}/2026/12/`)).toHaveLength(2); // standard and restricted files for December
    expect(await files(`archive/${a}/2026/11/`)).toHaveLength(1);
    expect(await files(`archive/${b}/2026/12/`)).toHaveLength(1);
    expect(await files(`archive/${later}/`)).toEqual([]);
    const december = await files(`archive/${a}/2026/12/`);
    const standard = await rows(december.find((k) => k.includes("-standard-")) ?? "");
    expect(standard).toHaveLength(120);
    expect(new Set(standard.map((r) => r["tenantId"]))).toEqual(new Set([a]));
    const restricted = await rows(december.find((k) => k.includes("-restricted-")) ?? "");
    expect(restricted).toHaveLength(5);
    expect(restricted.every((r) => r["tier"] === "restricted" && !String(r["payload"]).includes("4111"))).toBe(true);
    const keys = await files(`archive/${a}/`);
    expect(
      keys.every((k) =>
        /^archive\/[0-9a-f-]{36}\/2026\/1[12]\/events-\d{8}T\d{6}-(standard|restricted)-\d+\.parquet$/.test(k),
      ),
    ).toBe(true);

    // Every exported record is ARCHIVED; the later tenant's are not.
    expect(await db.collection("events_archive").countDocuments({ tenantId: a, status: "ARCHIVED" })).toBe(160);
    expect(await db.collection("events_restricted_audit").countDocuments({ tenantId: a, status: "ARCHIVED" })).toBe(5);
    expect(await db.collection("events_archive").countDocuments({ tenantId: later, status: "ARCHIVED" })).toBe(0);

    // A second run exports nothing new.
    clock = new Date(clock.getTime() + 60_000);
    expect(await coldTier.purgeRetention(scheduler)).toMatchObject({ processedCount: 0, failedCount: 0 });
    expect(await files(`archive/${a}/`)).toHaveLength(3);
  }, 600_000);

  it("FR-EVT-07 a failed upload marks nothing, counts as failed, and the next run exports those events", async () => {
    const t = randomUUID();
    retention = 30;
    await seed(archive, t, 12);
    const failing = new ColdTierService({
      archive: new ArchiveRepository(db),
      store: { write: () => Promise.reject(new Error("object store down")) },
      logger,
      now: () => clock,
    });
    expect(await failing.purgeRetention(scheduler)).toMatchObject({ processedCount: 0, failedCount: 12 });
    expect(await db.collection("events_archive").countDocuments({ tenantId: t, status: "ARCHIVED" })).toBe(0);
    clock = new Date(clock.getTime() + 60_000);
    expect(await coldTier.purgeRetention(scheduler)).toMatchObject({ processedCount: 12, failedCount: 0 });
    expect(await db.collection("events_archive").countDocuments({ tenantId: t, status: "ARCHIVED" })).toBe(12);
  }, 600_000);

  it("FR-EVT-07 only the scheduler may run it", async () => {
    const user = {
      kind: "user",
      userId: randomUUID(),
      tenantId: randomUUID(),
      tenantSlug: "t",
      roles: ["PLATFORM_ADMIN"],
      tokenId: "x",
    } as never;
    const error = await coldTier.purgeRetention(user).catch((e: unknown) => e);
    expect((error as { code?: string }).code).toBe("FORBIDDEN");
  });
});
