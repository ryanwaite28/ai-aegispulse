// events.purgeRetention (§6.2, FR-EVT-07 part 2): scheduler-trigger only (SERVICE token with act
// events.purgeRetention). Parse an empty body → one service call → JobRunSummary.
import type { JwtVerifier } from "@aegispulse/ts-platform/auth";
import { DomainError } from "@aegispulse/ts-platform/errors";
import type { HttpServer } from "@aegispulse/ts-platform/http";
import { getContext } from "@aegispulse/ts-platform/logging";
import { z } from "zod";
import type { ColdTierService } from "../../service/cold-tier.service.js";

const empty = z.object({}).strict();

export function registerColdTierRoutes(app: HttpServer, verifier: JwtVerifier, coldTier: ColdTierService): void {
  app.post("/internal/v1/purgeRetention", async (req) => {
    const authorization = typeof req.headers["authorization"] === "string" ? req.headers["authorization"] : undefined;
    const principal = await verifier.authorizeInternal(authorization, "events.purgeRetention");
    if (!empty.safeParse(req.body ?? {}).success) {
      throw new DomainError("VALIDATION_ERROR", "request failed validation", {
        details: [{ field: "body", message: "expected an empty object" }],
      });
    }
    const ctx = getContext();
    return {
      data: await coldTier.purgeRetention(principal),
      meta: {
        ...(ctx.requestId === undefined ? {} : { requestId: ctx.requestId }),
        ...(ctx.correlationId === undefined ? {} : { correlationId: ctx.correlationId }),
      },
    };
  });
}
