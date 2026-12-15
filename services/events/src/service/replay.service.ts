// Replay jobs (FR-RPL-01, FR-RPL-04; spec FR-RPL-01-04). TENANT_ADMIN for its own tenant; PLATFORM_ADMIN names the
// tenant with X-Aegis-Tenant. This service records and reports jobs; the runner (FR-RPL-02) publishes them.
import { randomUUID } from "node:crypto";
import type { Principal } from "@aegispulse/ts-platform/auth";
import { tenantAccess } from "@aegispulse/ts-platform/auth";
import { DomainError } from "@aegispulse/ts-platform/errors";
import type { Logger } from "@aegispulse/ts-platform/logging";
import type { EventQueryRepository } from "../db/event-query.repository.js";
import type { ReplayJob, ReplayJobRepository } from "../db/replay-job.repository.js";
import { cancellable, replayFilter, replayGeneration, replayTarget, type ReplayFilterInput } from "../domain/replay.js";
import type { IdempotentActions } from "./idempotent-actions.js";

const ROLES = ["TENANT_ADMIN", "PLATFORM_ADMIN"] as const;

export interface CreateReplayInput {
  readonly filter: ReplayFilterInput;
  readonly target: string;
  readonly reason: string;
  readonly dryRun?: boolean | undefined;
  readonly maxEvents: number;
}

export interface ReplayServiceDeps {
  /** HTTP Idempotency-Key store (§3, NFR-02). */
  readonly idempotency: IdempotentActions;
  readonly jobs: ReplayJobRepository;
  readonly archive: EventQueryRepository;
  /** Whether a delay route leads back into the queue (the kit's replayRoute over the contract topology). */
  readonly isReplayable: (queue: string) => boolean;
  readonly logger: Logger;
  readonly now?: () => Date;
}

export class ReplayService {
  private readonly now: () => Date;

  constructor(private readonly deps: ReplayServiceDeps) {
    this.now = deps.now ?? ((): Date => new Date());
  }

  async create(
    principal: Principal,
    actingTenant: string | undefined,
    input: CreateReplayInput,
    idempotencyKey?: string,
  ): Promise<{ jobId: string; matchedCount?: number }> {
    const { tenantId, actor } = tenantAccess(principal, actingTenant, ROLES); // authorized before any stored answer
    return this.deps.idempotency.run(
      { tenantId, subject: actor, scope: "createReplayJob", key: idempotencyKey, request: input },
      () => this.createNow(principal, actingTenant, input),
    );
  }

  private async createNow(
    principal: Principal,
    actingTenant: string | undefined,
    input: CreateReplayInput,
  ): Promise<{ jobId: string; matchedCount?: number }> {
    const access = tenantAccess(principal, actingTenant, ROLES);
    const filter = replayFilter(input.filter);
    replayTarget(input.target, this.deps.isReplayable);
    if (input.reason.trim().length < 10) {
      throw new DomainError("VALIDATION_ERROR", "request failed validation", {
        details: [{ field: "reason", message: "at least 10 characters" }],
      });
    }
    const createdAt = this.now();
    const matchedCount = await this.deps.archive.countForReplay(access.tenantId, filter, input.maxEvents);
    const dryRun = input.dryRun === true;
    const job: ReplayJob = {
      jobId: randomUUID(),
      tenantId: access.tenantId,
      requestedBy: access.actor,
      filter: input.filter,
      target: input.target,
      reason: input.reason,
      dryRun,
      maxEvents: input.maxEvents,
      // A dry run only counts: it is recorded as done so the count stays on file, and no runner picks it up.
      status: dryRun ? "COMPLETED" : "PENDING",
      matchedCount,
      publishedCount: 0,
      lastCheckpoint: null,
      generation: replayGeneration(createdAt),
      cancelRequested: false,
      createdAt,
      startedAt: null,
      finishedAt: dryRun ? createdAt : null,
      error: null,
    };
    await this.deps.jobs.insert(job);
    this.deps.logger.info(
      {
        tenantId: access.tenantId,
        jobId: job.jobId,
        mode: filter.mode,
        target: job.target,
        dryRun,
        matchedCount,
        actor: access.actor,
        actingAsPlatformAdmin: access.actingAsPlatformAdmin,
      },
      "replay.job.created",
    );
    return dryRun ? { jobId: job.jobId, matchedCount } : { jobId: job.jobId };
  }

  async get(principal: Principal, actingTenant: string | undefined, jobId: string): Promise<ReplayJob> {
    const access = tenantAccess(principal, actingTenant, ROLES);
    const job = await this.deps.jobs.get(access.tenantId, jobId);
    if (job === null) throw new DomainError("NOT_FOUND", "replay job not found");
    return job;
  }

  async cancel(
    principal: Principal,
    actingTenant: string | undefined,
    jobId: string,
    idempotencyKey?: string,
  ): Promise<ReplayJob> {
    const { tenantId, actor } = tenantAccess(principal, actingTenant, ROLES);
    return this.deps.idempotency.run(
      { tenantId, subject: actor, scope: "cancelReplayJob", key: idempotencyKey, request: { jobId } },
      () => this.cancelNow(principal, actingTenant, jobId),
    );
  }

  private async cancelNow(principal: Principal, actingTenant: string | undefined, jobId: string): Promise<ReplayJob> {
    const access = tenantAccess(principal, actingTenant, ROLES);
    const job = await this.deps.jobs.get(access.tenantId, jobId);
    if (job === null) throw new DomainError("NOT_FOUND", "replay job not found");
    if (!cancellable(job.status)) {
      throw new DomainError("CONFLICT", `the job is ${job.status} and can no longer be cancelled`);
    }
    const after = await this.deps.jobs.cancel(access.tenantId, jobId, this.now());
    this.deps.logger.info({ tenantId: access.tenantId, jobId, actor: access.actor }, "replay.job.cancel_requested");
    return after ?? job;
  }
}
