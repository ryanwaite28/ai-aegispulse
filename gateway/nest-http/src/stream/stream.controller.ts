// GET /v1/stream (FR-SSE-01/02; spec FR-SSE-01-02-streaming): transport only. The guard authenticates and checks the
// contract roles; the tenant comes from the token (PLATFORM_ADMIN names it with X-Aegis-Tenant, the kit's rule); the
// StreamHub filters, projects and limits. Last-Event-ID is accepted and not replayed (best-effort, FR-SSE-02).
import { Controller, Headers, Inject, Req, Sse } from "@nestjs/common";
import type { Observable } from "rxjs";
import { tenantAccess } from "@aegispulse/ts-platform/auth";
import { DomainError } from "@aegispulse/ts-platform/errors";
import type { GatewayRoute } from "@aegispulse/contracts/generated/ts/gateway-routes.ts";
import { STREAM_HUB } from "../config.js";
import { Operation, type AuthenticatedRequest } from "../common/guards/jwt-auth.guard.js";
import { forwardFrom } from "../common/mappers/forward.js";
import type { StreamFrame, StreamHub } from "./streams.js";

type H = Record<string, string | string[] | undefined>;
/** gateway.public.yaml x-aegis-roles of getStream (the guard enforces the same list). */
const STREAM_ROLES: GatewayRoute["roles"] = ["VIEWER", "ANALYST", "TENANT_ADMIN", "PLATFORM_ADMIN"];

interface StreamRequest extends AuthenticatedRequest {
  raw?: { socket?: { writableLength?: number } };
}

@Controller()
export class StreamController {
  constructor(@Inject(STREAM_HUB) private readonly hub: StreamHub) {}

  @Operation("getStream")
  @Sse("v1/stream")
  async stream(@Req() req: StreamRequest, @Headers() headers: H): Promise<Observable<StreamFrame>> {
    const principal = req.principal;
    if (principal === undefined) throw new DomainError("UNAUTHORIZED", "authentication required");
    const access = tenantAccess(principal, forwardFrom(headers, { tenant: true }).tenant, STREAM_ROLES);
    const socket = req.raw?.socket;
    const last = headers["last-event-id"];
    // Accepted, never replayed (best-effort, FR-SSE-02): only echoed on frames without an event.
    const lastEventId = typeof last === "string" && /^[\x21-\x7e]{1,128}$/.test(last) ? last : undefined;
    return Promise.resolve(
      this.hub.stream({
        userKey: access.actor,
        tenantId: access.tenantId,
        actingAsPlatformAdmin: access.actingAsPlatformAdmin,
        backlog: () => socket?.writableLength ?? 0,
        ...(lastEventId === undefined ? {} : { lastEventId }),
      }),
    );
  }
}
