// Replay job actions (§6.2 events.createReplayJob / getReplayJob / cancelReplayJob; FR-RPL-01, FR-RPL-04). Transport
// only: authenticate → validate shape (zod, mirroring events.internal.yaml) → one service call → contract view.
import type { JwtVerifier } from "@aegispulse/ts-platform/auth";
import { DomainError } from "@aegispulse/ts-platform/errors";
import type { HttpServer } from "@aegispulse/ts-platform/http";
import { getContext } from "@aegispulse/ts-platform/logging";
import { z } from "zod";
import type { ReplayJob } from "../../db/replay-job.repository.js";
import { MAX_EVENTS } from "../../domain/replay.js";
import type { ReplayService } from "../../service/replay.service.js";

const uuid = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
const iso = z.iso.datetime({ offset: true });
const create = z
  .object({
    filter: z
      .object({
        correlationId: z.string().min(1).max(200).optional(),
        eventType: z.string().min(1).max(200).optional(),
        from: iso.optional(),
        to: iso.optional(),
      })
      .strict(),
    target: z.string().regex(/^(ORIGINAL_ROUTE|QUEUE:[A-Za-z0-9._-]+)$/),
    reason: z.string().min(10).max(2000),
    dryRun: z.boolean().optional(),
    maxEvents: z.number().int().min(1).max(MAX_EVENTS),
  })
  .strict();
const byId = z.object({ jobId: uuid }).strict();

function parse<T>(schema: z.ZodType<T>, body: unknown): T {
  const r = schema.safeParse(body ?? {});
  if (r.success) return r.data;
  throw new DomainError("VALIDATION_ERROR", "request failed validation", {
    details: r.error.issues.map((i) => ({ field: i.path.join(".") || "body", message: i.message })),
  });
}

const header = (headers: Record<string, unknown>, name: string): string | undefined =>
  typeof headers[name] === "string" ? headers[name] : undefined;

function meta(): Record<string, string> {
  const ctx = getContext();
  return {
    ...(ctx.requestId === undefined ? {} : { requestId: ctx.requestId }),
    ...(ctx.correlationId === undefined ? {} : { correlationId: ctx.correlationId }),
  };
}

/** Contract ReplayJob. */
export function replayJobView(j: ReplayJob): Record<string, unknown> {
  return {
    jobId: j.jobId,
    tenantId: j.tenantId,
    requestedBy: j.requestedBy,
    filter: j.filter,
    target: j.target,
    reason: j.reason,
    dryRun: j.dryRun,
    maxEvents: j.maxEvents,
    status: j.status,
    matchedCount: j.matchedCount,
    publishedCount: j.publishedCount,
    lastCheckpoint:
      j.lastCheckpoint === null
        ? null
        : { occurredAt: j.lastCheckpoint.occurredAt.toISOString(), eventId: j.lastCheckpoint.eventId },
    generation: j.generation,
    createdAt: j.createdAt.toISOString(),
    startedAt: j.startedAt === null ? null : j.startedAt.toISOString(),
    finishedAt: j.finishedAt === null ? null : j.finishedAt.toISOString(),
    error: j.error,
  };
}

export function registerReplayRoutes(app: HttpServer, verifier: JwtVerifier, replays: ReplayService): void {
  const auth = (headers: Record<string, unknown>, action: string): ReturnType<JwtVerifier["authorizeInternal"]> =>
    verifier.authorizeInternal(header(headers, "authorization"), `events.${action}`);
  const tenant = (headers: Record<string, unknown>): string | undefined => header(headers, "x-aegis-tenant");

  app.post("/internal/v1/createReplayJob", async (req, reply) => {
    const principal = await auth(req.headers, "createReplayJob");
    const accepted = await replays.create(
      principal,
      tenant(req.headers),
      parse(create, req.body),
      header(req.headers, "idempotency-key"),
    );
    return reply.status(202).send({ data: accepted, meta: meta() });
  });
  app.post("/internal/v1/getReplayJob", async (req) => {
    const principal = await auth(req.headers, "getReplayJob");
    const job = await replays.get(principal, tenant(req.headers), parse(byId, req.body).jobId);
    return { data: replayJobView(job), meta: meta() };
  });
  app.post("/internal/v1/cancelReplayJob", async (req) => {
    const principal = await auth(req.headers, "cancelReplayJob");
    const job = await replays.cancel(
      principal,
      tenant(req.headers),
      parse(byId, req.body).jobId,
      header(req.headers, "idempotency-key"),
    );
    return { data: replayJobView(job), meta: meta() };
  });
}
