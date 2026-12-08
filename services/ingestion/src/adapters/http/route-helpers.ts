// What every internal management route of ingestion does around its one service call (§6.2, §8.2): authenticate the
// action, validate the body's shape, and wrap the answer in the success envelope. Transport only.
import type { JwtVerifier, Principal } from "@aegispulse/ts-platform/auth";
import { DomainError } from "@aegispulse/ts-platform/errors";
import { getContext } from "@aegispulse/ts-platform/logging";
import { z } from "zod";

export const uuid = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
export const trust = z.enum(["TRUSTED", "UNTRUSTED"]);
/** `limit` and `cursor` of a list action. */
export const page = {
  limit: z.number().int().min(1).max(100).optional(),
  cursor: z
    .string()
    .max(1024)
    .regex(/^[A-Za-z0-9_-]+$/)
    .optional(),
};

export function parse<T>(schema: z.ZodType<T>, body: unknown): T {
  const r = schema.safeParse(body);
  if (r.success) return r.data;
  throw new DomainError("VALIDATION_ERROR", "request failed validation", {
    details: r.error.issues.map((i) => ({ field: i.path.join(".") || "body", message: i.message })),
  });
}

export function success<T>(data: T, nextCursor?: string): { data: T; meta: Record<string, string> } {
  const ctx = getContext();
  return {
    data,
    meta: {
      ...(ctx.requestId === undefined ? {} : { requestId: ctx.requestId }),
      ...(ctx.correlationId === undefined ? {} : { correlationId: ctx.correlationId }),
      ...(nextCursor === undefined ? {} : { nextCursor }),
    },
  };
}

export const idemKey = (headers: Record<string, unknown>): string | undefined => {
  const v = headers["idempotency-key"];
  return typeof v === "string" ? v : undefined;
};

/** `auth(headers, "createConnector")` verifies the token for `ingestion.createConnector`. */
export function authorizer(
  verifier: JwtVerifier,
): (headers: Record<string, unknown>, action: string) => Promise<Principal> {
  return (headers, action) =>
    verifier.authorizeInternal(
      typeof headers["authorization"] === "string" ? headers["authorization"] : undefined,
      `ingestion.${action}`,
    );
}
