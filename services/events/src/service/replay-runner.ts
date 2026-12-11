// ReplayRunner (FR-RPL-02, FR-RPL-04; spec FR-RPL-01-04 §2.2). One job at a time per runner, any number of runners:
//   claim the oldest PENDING job (or a RUNNING one whose runner's lease lapsed) → ops.replay.started (first start only)
//   → read matching archived events in (occurredAt, eventId) order after the checkpoint → publish each to its target
//   queues at ≤ 200 msg/s with publisher confirms → mark it REPLAYED in the archive → every 100 messages: checkpoint,
//   renew the lease, stop if cancelled → COMPLETED / CANCELLED / FAILED and ops.replay.completed.
// A runner that dies loses its lease; the next claims the job and resumes after the last checkpoint, so at most the
// 100 messages since it are published twice (with the same generation: consumers drop them, FR-RPL-03).
import { setTimeout as sleep } from "node:timers/promises";
import type { Logger } from "@aegispulse/ts-platform/logging";
import type { MongoClient } from "mongodb";
import type { ArchiveRepository, ArchivedEvent } from "../db/archive.repository.js";
import type { EventQueryRepository } from "../db/event-query.repository.js";
import type { MongoOutboxRepository } from "../db/outbox.repository.js";
import type { ReplayJob, ReplayJobRepository } from "../db/replay-job.repository.js";
import { replayEnvelope } from "../domain/replay-envelope.js";
import { originalQueues, producerPrincipal, type Binding } from "../domain/replay-route.js";
import { replayFilter, replayTarget } from "../domain/replay.js";
import { replayAudit } from "./events.js";

export const CHECKPOINT_EVERY = 100;
export const MAX_RATE_PER_SECOND = 200;
export const LEASE_MS = 60_000;

/** One replayed copy to one queue (implemented in storage/replay-publisher.ts over the delay routes). */
export interface ReplayPublishPort {
  isReplayable(queue: string): boolean;
  publish(
    queue: string,
    message: {
      envelope: ReturnType<typeof replayEnvelope>;
      jobId: string;
      generation: number;
      producer: string;
    },
  ): Promise<void>;
}

export interface ReplayRunnerDeps {
  readonly client: MongoClient;
  readonly jobs: ReplayJobRepository;
  readonly events: EventQueryRepository;
  readonly archive: ArchiveRepository;
  readonly outbox: MongoOutboxRepository;
  readonly publisher: ReplayPublishPort;
  readonly bindings: readonly Binding[];
  readonly owner: string;
  readonly version: string;
  readonly logger: Logger;
  readonly now?: () => Date;
  readonly ratePerSecond?: number;
  readonly checkpointEvery?: number;
}

export type RunOutcome = "idle" | "COMPLETED" | "CANCELLED" | "FAILED" | "lost";

export class ReplayRunner {
  private readonly now: () => Date;
  private readonly rate: number;
  private readonly every: number;
  private stopped = false;
  private loop: Promise<void> | undefined;

  constructor(private readonly deps: ReplayRunnerDeps) {
    this.now = deps.now ?? ((): Date => new Date());
    this.rate = deps.ratePerSecond ?? MAX_RATE_PER_SECOND;
    this.every = deps.checkpointEvery ?? CHECKPOINT_EVERY;
  }

  /** Polls for jobs until stop(). */
  start(pollMs = 5_000): void {
    this.loop = (async (): Promise<void> => {
      while (!this.stopped) {
        try {
          if ((await this.runOne()) === "idle") await sleep(pollMs);
        } catch (error: unknown) {
          this.deps.logger.error({ err: error }, "replay.runner.error");
          await sleep(pollMs);
        }
      }
    })();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    await this.loop;
  }

  /** Claims and runs one job to its end (or until this runner loses it). */
  async runOne(): Promise<RunOutcome> {
    const job = await this.deps.jobs.claim(this.deps.owner, this.now(), LEASE_MS);
    if (job === null) return "idle";
    const log = { tenantId: job.tenantId, jobId: job.jobId };
    if (job.publishedCount === 0 && job.lastCheckpoint === null) await this.audit("ops.replay.started", job);
    this.deps.logger.info({ ...log, resumeAfter: job.lastCheckpoint?.eventId ?? null }, "replay.job.running");
    try {
      return await this.run(job);
    } catch (error: unknown) {
      const done = await this.deps.jobs.finish(job.jobId, this.deps.owner, "FAILED", this.now(), "REPLAY_FAILED");
      if (done !== null) await this.audit("ops.replay.completed", done, "FAILED");
      this.deps.logger.error({ ...log, err: error }, "replay.job.failed");
      return "FAILED";
    }
  }

  private async run(job: ReplayJob): Promise<RunOutcome> {
    const filter = replayFilter(job.filter);
    const target = replayTarget(job.target, (q) => this.deps.publisher.isReplayable(q));
    let published = job.publishedCount;
    let checkpoint = job.lastCheckpoint;
    let sinceCheckpoint = 0;
    const windowStart = Date.now();
    let sentInWindow = 0;
    while (published < job.maxEvents) {
      const batch = await this.deps.events.replayBatch(
        job.tenantId,
        filter,
        checkpoint,
        Math.min(this.every, job.maxEvents - published),
      );
      if (batch.length === 0) break;
      for (const event of batch) {
        await this.publish(job, event, target);
        published++;
        sentInWindow++;
        checkpoint = { occurredAt: event.occurredAt, eventId: event.eventId };
        sinceCheckpoint++;
        // ≤ rate msg/s: never ahead of the time the messages sent so far are allowed to take.
        const ahead = (sentInWindow * 1000) / this.rate - (Date.now() - windowStart);
        if (ahead > 0) await sleep(ahead);
      }
      if (sinceCheckpoint >= this.every || batch.length < this.every) {
        sinceCheckpoint = 0;
        const held = await this.deps.jobs.checkpoint(
          job.jobId,
          this.deps.owner,
          { publishedCount: published, lastCheckpoint: checkpoint },
          new Date(this.now().getTime() + LEASE_MS),
        );
        if (held === null) return "lost";
        if (held.cancelRequested) return this.end(held, "CANCELLED");
      }
    }
    const held = await this.deps.jobs.checkpoint(
      job.jobId,
      this.deps.owner,
      { publishedCount: published, lastCheckpoint: checkpoint },
      new Date(this.now().getTime() + LEASE_MS),
    );
    if (held === null) return "lost";
    return this.end(held, held.cancelRequested ? "CANCELLED" : "COMPLETED");
  }

  private async publish(job: ReplayJob, event: ArchivedEvent, target: ReturnType<typeof replayTarget>): Promise<void> {
    const queues =
      target.kind === "QUEUE" ? [target.queue] : originalQueues(this.deps.bindings, event.exchange, event.routingKey);
    const origin = producerPrincipal(event.producer);
    if (origin !== undefined) {
      const envelope = replayEnvelope(event);
      for (const queue of queues) {
        await this.deps.publisher.publish(queue, {
          envelope,
          jobId: job.jobId,
          generation: job.generation,
          producer: origin,
        });
      }
    } else {
      this.deps.logger.warn({ jobId: job.jobId, eventId: event.eventId }, "replay.event.unattributable");
    }
    await this.deps.archive.markReplayed(job.tenantId, event.eventId, job.jobId, this.now());
  }

  private async end(job: ReplayJob, status: "COMPLETED" | "CANCELLED"): Promise<RunOutcome> {
    const done = await this.deps.jobs.finish(job.jobId, this.deps.owner, status, this.now(), null);
    if (done === null) return "lost";
    await this.audit("ops.replay.completed", done, status);
    this.deps.logger.info(
      { tenantId: done.tenantId, jobId: done.jobId, status, publishedCount: done.publishedCount },
      "replay.job.ended",
    );
    return status;
  }

  private async audit(
    eventType: "ops.replay.started" | "ops.replay.completed",
    job: ReplayJob,
    status?: "COMPLETED" | "CANCELLED" | "FAILED",
  ): Promise<void> {
    const session = this.deps.client.startSession();
    try {
      await session.withTransaction(async () => {
        await this.deps.outbox.enqueue(session, replayAudit(this.deps.version, eventType, job, status), this.now());
      });
    } finally {
      await session.endSession();
    }
  }
}
