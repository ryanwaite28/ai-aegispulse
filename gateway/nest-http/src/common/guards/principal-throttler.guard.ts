// Per-pod rate limit (NFR-08 "defense only", @nestjs/throttler in memory): per authenticated principal, after the JWT
// guard has set it. Unauthenticated routes are left to their own limits (FR-AUTH-01 login throttling in the registry,
// webhook HMAC, the ingress per-IP limit): behind the ingress every request has the same peer address.
import { type ExecutionContext, Injectable } from "@nestjs/common";
import { ThrottlerGuard } from "@nestjs/throttler";
import { DomainError } from "@aegispulse/ts-platform/errors";
import type { AuthenticatedRequest } from "./jwt-auth.guard.js";

/** 1,200 requests per minute per principal and pod: 20/s on average, the ingress's per-IP rate (§5.9). */
export const PRINCIPAL_LIMIT = { name: "principal", ttl: 60_000, limit: 1_200 } as const;

@Injectable()
export class PrincipalThrottlerGuard extends ThrottlerGuard {
  protected override async shouldSkip(context: ExecutionContext): Promise<boolean> {
    return Promise.resolve(context.switchToHttp().getRequest<AuthenticatedRequest>().principal === undefined);
  }

  protected override async getTracker(req: Record<string, unknown>): Promise<string> {
    const principal = (req as Partial<AuthenticatedRequest>).principal;
    if (principal === undefined) return Promise.resolve("anonymous"); // not reached: shouldSkip
    const who = principal.kind === "user" ? `u:${principal.userId}` : `i:${principal.clientId}`;
    return Promise.resolve(`${principal.tenantId}:${who}`);
  }

  protected override async throwThrottlingException(): Promise<void> {
    throw new DomainError("RATE_LIMITED", "too many requests; retry later");
  }
}
