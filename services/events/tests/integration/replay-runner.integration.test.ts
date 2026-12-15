// FR-RPL-02 / FR-RPL-04 against a real MongoDB 8 replica set: the runner publishes in order, checkpoints, resumes
// after a kill, stops on cancel, keeps its rate, and audits. The publisher is a fake that records each copy; the
// route over the broker is in replay-publish.integration.test.ts.
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { Writable } from "node:stream";
import { MongoClient, type Db } from "mongodb";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { CanonicalEnvelope } from "@aegispulse/contracts/generated/ts/envelope.ts";
import type { UserPrincipal } from "@aegispulse/ts-platform/auth";
import { createLogger } from "@aegispulse/ts-platform/logging";
import { startMongo, type MongoEnv } from "../../../../packages/ts-platform/tests/integration/env.js";
import { ArchiveRepository } from "../../src/db/archive.repository.js";
import { EventQueryRepository } from "../../src/db/event-query.repository.js";
import { MongoOutboxRepository } from "../../src/db/outbox.repository.js";
import { ReplayJobRepository } from "../../src/db/replay-job.repository.js";
import { ArchiveService } from "../../src/service/archive.service.js";
import { ReplayService } from "../../src/service/replay.service.js";
import { ReplayRunner, type ReplayPublishPort } from "../../src/service/replay-runner.js";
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
let archive: ArchiveService;
let jobs: ReplayService;
let clock = new Date("2026-12-11T12:00:00Z");

const admin = (tenantId: string): UserPrincipal => ({
  kind: "user",
  userId: randomUUID(),
  tenantId,
  tenantSlug: "t",
  roles: ["TENANT_ADMIN"],
  tokenId: randomUUID(),
});

/** Archives n events of one tenant through the real archive service, one minute apart. */
async function seed(tenantId: string, n: number, correlationId: string): Promise<string[]> {
  const docs: CanonicalEnvelope[] = [];
  const base = Date.parse("2026-12-05T00:00:00Z");
  for (let i = 0; i < n; i++) {
    const eventId = randomUUID();
    docs.push({
      eventId,
      correlationId,
      causationId: null,
      tenantId,
      schemaVersion: "1.0.0",
      eventType: "classification.finalized",
      source: "service:events",
      producer: "aegispulse-events@0000000",
      occurredAt: new Date(base + i * 1000).toISOString(),
      ingestedAt: new Date(base + i * 1000 + 10).toISOString(),
      idempotencyKey: `k-${eventId}`,
      classification: { sensitivity: "INTERNAL", status: "INGESTED", classification_source: "PRODUCER" },
      // No random digits in the payload: a random UUID passes the Stage 1 card check about once in 8,000 and moves
      // its record to the restricted tier (pipeline 209 counted 4,998 in the standard one).
      payload: { ref: `alert-${String(i)}`, eventType: "external.market.alert", final_severity: "HIGH" },
    } as unknown as CanonicalEnvelope);
  }
  for (const env of docs) {
    await archive.archiveEvent(env, {
      exchange: "aegispulse.enrichment",
      routingKey: env.eventType,
      replayJob: undefined,
    });
  }
  return docs.map((d) => d.eventId);
}

class RecordingPublisher implements ReplayPublishPort {
  readonly sent: { queue: string; eventId: string; generation: number; producer: string; jobId: string }[] = [];
  constructor(private readonly failAfter = Number.POSITIVE_INFINITY) {}
  isReplayable(queue: string): boolean {
    return queue === "orchestrator.correlation.q";
  }
  publish(queue: string, m: Parameters<ReplayPublishPort["publish"]>[1]): Promise<void> {
    if (this.sent.length >= this.failAfter) return Promise.reject(new Error("runner killed"));
    this.sent.push({
      queue,
      eventId: m.envelope.eventId,
      generation: m.generation,
      producer: m.producer,
      jobId: m.jobId,
    });
    return Promise.resolve();
  }
}

const runner = (publisher: ReplayPublishPort, owner: string, rate = 1_000_000): ReplayRunner =>
  new ReplayRunner({
    client: mongo,
    jobs: new ReplayJobRepository(db),
    events: new EventQueryRepository(db),
    archive: new ArchiveRepository(db),
    outbox: new MongoOutboxRepository(db),
    publisher,
    bindings: [
      {
        exchange: "aegispulse.enrichment",
        queue: "orchestrator.correlation.q",
        routingKey: "classification.finalized",
      },
    ],
    owner,
    version: "abc1234",
    logger,
    now: () => clock,
    ratePerSecond: rate,
  });

const job = (jobId: string): Promise<Record<string, unknown> | null> =>
  db.collection("replay_jobs").findOne({ jobId }, { projection: { _id: 0 } });

beforeAll(async () => {
  mongoEnv = await startMongo();
  mongo = new MongoClient(mongoEnv.uri);
  await mongo.connect();
  db = mongo.db("aegispulse_events");
  const require = createRequire(import.meta.url);
  await (require("../../src/db/mongo-migrations/20261122000001-baseline.cjs") as { up(db: Db): Promise<void> }).up(db);
  archive = new ArchiveService({
    client: mongo,
    archive: new ArchiveRepository(db),
    outbox: new MongoOutboxRepository(db),
    entities: { resolve: () => Promise.resolve([]) },
    tenants: { retentionDays: () => Promise.resolve(400) },
    version: "abc1234",
    logger,
  });
  jobs = new ReplayService({
    idempotency: new IdempotentActions(new IdempotencyRecordRepository(db)),
    jobs: new ReplayJobRepository(db),
    archive: new EventQueryRepository(db),
    isReplayable: (q) => q === "orchestrator.correlation.q",
    logger,
    now: () => clock,
  });
}, 600_000);

afterAll(async () => {
  await mongo?.close();
  await mongoEnv?.stop();
});

describe("replay runner (FR-RPL-02, FR-RPL-04)", () => {
  it("FR-RPL-02 backfill: 5,000 events into a queue, in order, each once, with the job's generation and the original producer", async () => {
    const tenant = randomUUID();
    const corr = `corr-${randomUUID()}`;
    const ids = await seed(tenant, 5_000, corr);
    const user = admin(tenant);
    const { jobId } = await jobs.create(user, undefined, {
      filter: { correlationId: corr },
      target: "QUEUE:orchestrator.correlation.q",
      reason: "Backfill the correlation queue",
      maxEvents: 10_000,
    });
    const publisher = new RecordingPublisher();
    expect(await runner(publisher, "runner-a").runOne()).toBe("COMPLETED");
    expect(publisher.sent.map((s) => s.eventId)).toEqual(ids);
    expect(new Set(publisher.sent.map((s) => `${s.queue}|${s.generation}|${s.producer}|${s.jobId}`))).toEqual(
      new Set([`orchestrator.correlation.q|${String(Math.floor(clock.getTime() / 1000))}|svc_events|${jobId}`]),
    );
    expect(await job(jobId)).toMatchObject({
      status: "COMPLETED",
      publishedCount: 5_000,
      lastCheckpoint: { eventId: ids.at(-1) },
      leaseOwner: null,
    });
    // FR-RPL-04: every replayed record is marked, in whichever tier it lives, and the run is audited (started and
    // completed).
    const replayed = { tenantId: tenant, status: "REPLAYED", "replay.lastJobId": jobId };
    const marked = await Promise.all(
      ["events_archive", "events_restricted_audit"].map((c) => db.collection(c).countDocuments(replayed)),
    );
    expect(marked.reduce((a, b) => a + b, 0)).toBe(5_000);
    const audit = await db
      .collection("outbox")
      .find({ "envelope.payload.jobId": jobId }, { projection: { _id: 0, routingKey: 1, "envelope.payload": 1 } })
      .toArray();
    expect(audit.map((a) => a["routingKey"]).sort()).toEqual(["ops.replay.completed", "ops.replay.started"]);
    expect(audit.find((a) => a["routingKey"] === "ops.replay.completed")?.["envelope"]).toMatchObject({
      payload: { status: "COMPLETED", publishedCount: 5_000, requestedBy: user.userId, actorId: user.userId },
    });
    // Nothing else is due.
    expect(await runner(new RecordingPublisher(), "runner-b").runOne()).toBe("idle");
  }, 600_000);

  it("FR-RPL-02 a runner killed mid-job: the job resumes from its last checkpoint after the lease lapses", async () => {
    const tenant = randomUUID();
    const corr = `corr-${randomUUID()}`;
    const ids = await seed(tenant, 450, corr);
    const { jobId } = await jobs.create(admin(tenant), undefined, {
      filter: { correlationId: corr },
      target: "QUEUE:orchestrator.correlation.q",
      reason: "Resume after a crash",
      maxEvents: 10_000,
    });
    const dying = new RecordingPublisher(250);
    // The first runner fails while publishing the 251st copy: its job ends FAILED only if it can record that, so
    // emulate a kill instead: run it until it throws, then forget it without letting it finish.
    const killed = runner(dying, "runner-a");
    const claimed = await new ReplayJobRepository(db).claim("runner-a", clock, 60_000);
    expect(claimed?.jobId).toBe(jobId);
    const run = (killed as unknown as { run(j: unknown): Promise<string> }).run(claimed);
    await expect(run).rejects.toThrow("runner killed");
    expect(await job(jobId)).toMatchObject({ status: "RUNNING", publishedCount: 200, leaseOwner: "runner-a" });
    // Within the lease nobody takes it; after it, the next runner does and resumes after event 200.
    expect(await runner(new RecordingPublisher(), "runner-b").runOne()).toBe("idle");
    clock = new Date(clock.getTime() + 61_000);
    const resumed = new RecordingPublisher();
    expect(await runner(resumed, "runner-b").runOne()).toBe("COMPLETED");
    expect(resumed.sent.map((s) => s.eventId)).toEqual(ids.slice(200));
    expect(await job(jobId)).toMatchObject({ status: "COMPLETED", publishedCount: 450 });
    // 50 copies (events 201 to 250) went out twice, with the same generation: consumers drop the second (FR-RPL-03).
    const twice = dying.sent.filter((s) => resumed.sent.some((r) => r.eventId === s.eventId));
    expect(twice).toHaveLength(50);
    expect(new Set([...dying.sent, ...resumed.sent].map((s) => s.generation)).size).toBe(1);
  }, 600_000);

  it("FR-RPL-04 cancel stops a running job at its next checkpoint; maxEvents caps it; a job without matches completes", async () => {
    const tenant = randomUUID();
    const corr = `corr-${randomUUID()}`;
    await seed(tenant, 300, corr);
    const user = admin(tenant);
    const { jobId } = await jobs.create(user, undefined, {
      filter: { correlationId: corr },
      target: "QUEUE:orchestrator.correlation.q",
      reason: "Cancel me midway",
      maxEvents: 10_000,
    });
    class CancellingPublisher extends RecordingPublisher {
      override async publish(queue: string, m: Parameters<ReplayPublishPort["publish"]>[1]): Promise<void> {
        await super.publish(queue, m);
        if (this.sent.length === 150) await jobs.cancel(user, undefined, jobId);
      }
    }
    const cancelling = new CancellingPublisher();
    expect(await runner(cancelling, "runner-c").runOne()).toBe("CANCELLED");
    expect(cancelling.sent).toHaveLength(200);
    expect(await job(jobId)).toMatchObject({ status: "CANCELLED", publishedCount: 200 });

    const capped = await jobs.create(user, undefined, {
      filter: { correlationId: corr },
      target: "QUEUE:orchestrator.correlation.q",
      reason: "Only the first 120",
      maxEvents: 120,
    });
    const few = new RecordingPublisher();
    expect(await runner(few, "runner-c").runOne()).toBe("COMPLETED");
    expect(few.sent).toHaveLength(120);
    expect(await job(capped.jobId)).toMatchObject({ publishedCount: 120 });

    const empty = await jobs.create(user, undefined, {
      filter: { correlationId: `corr-${randomUUID()}` },
      target: "ORIGINAL_ROUTE",
      reason: "Nothing matches this",
      maxEvents: 10,
    });
    expect(await runner(new RecordingPublisher(), "runner-c").runOne()).toBe("COMPLETED");
    expect(await job(empty.jobId)).toMatchObject({ status: "COMPLETED", publishedCount: 0 });
  }, 600_000);

  it("FR-RPL-02 ORIGINAL_ROUTE sends each event to the queues bound to its exchange and key; the rate is kept", async () => {
    const tenant = randomUUID();
    const corr = `corr-${randomUUID()}`;
    await seed(tenant, 60, corr);
    await jobs.create(admin(tenant), undefined, {
      filter: { correlationId: corr },
      target: "ORIGINAL_ROUTE",
      reason: "Replay to where they went",
      maxEvents: 10_000,
    });
    const publisher = new RecordingPublisher();
    const started = Date.now();
    expect(await runner(publisher, "runner-d", 200).runOne()).toBe("COMPLETED");
    const seconds = (Date.now() - started) / 1000;
    expect(publisher.sent).toHaveLength(60);
    expect(new Set(publisher.sent.map((s) => s.queue))).toEqual(new Set(["orchestrator.correlation.q"]));
    // 60 messages at ≤ 200 per second take at least 0.29 s.
    expect(seconds).toBeGreaterThanOrEqual(0.29);
  }, 600_000);
});
