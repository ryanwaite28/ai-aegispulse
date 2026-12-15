// /v1/events/replay* (FR-RPL-01, FR-RPL-04): TENANT_ADMIN for its own tenant, PLATFORM_ADMIN with X-Aegis-Tenant.
// Transport only; the events service validates filters and targets and runs the jobs.
import { Body, Controller, Get, Headers, HttpCode, Inject, Param, Post } from "@nestjs/common";
import type { EventsClient, EventsSchemas } from "../../clients/events.client.js";
import { Operation } from "../../common/guards/jwt-auth.guard.js";
import { success, type Success } from "../../common/mappers/envelope.js";
import { forwardFrom, objectBody, uuidParam } from "../../common/mappers/forward.js";
import { EVENTS } from "../../config.js";

type H = Record<string, string | string[] | undefined>;
type Job = EventsSchemas["ReplayJob"];

@Controller("v1/events/replay")
export class ReplayController {
  constructor(@Inject(EVENTS) private readonly events: EventsClient) {}

  @Operation("createReplayJob")
  @Post()
  @HttpCode(202)
  async create(@Headers() headers: H, @Body() body: unknown): Promise<Success<EventsSchemas["ReplayJobAccepted"]>> {
    const r = await this.events.call<"createReplayJob", EventsSchemas["ReplayJobAccepted"]>(
      "createReplayJob",
      objectBody(body) as EventsSchemas["CreateReplayJobInput"],
      forwardFrom(headers, { tenant: true, idempotency: true }),
    );
    return success(r.data);
  }

  @Operation("getReplayJob")
  @Get(":jobId")
  async get(@Headers() headers: H, @Param("jobId") jobId: string): Promise<Success<Job>> {
    const r = await this.events.call<"getReplayJob", Job>(
      "getReplayJob",
      { jobId: uuidParam(jobId, "jobId") },
      forwardFrom(headers, { tenant: true }),
    );
    return success(r.data);
  }

  @Operation("cancelReplayJob")
  @Post(":jobId/cancel")
  @HttpCode(200)
  async cancel(@Headers() headers: H, @Param("jobId") jobId: string): Promise<Success<Job>> {
    const r = await this.events.call<"cancelReplayJob", Job>(
      "cancelReplayJob",
      { jobId: uuidParam(jobId, "jobId") },
      forwardFrom(headers, { tenant: true, idempotency: true }),
    );
    return success(r.data);
  }
}
