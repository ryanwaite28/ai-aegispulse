// Shared by ingestion's management services (webhook sources, connectors): who may manage, and the keyset cursor of
// their lists.
import type { Principal } from "@aegispulse/ts-platform/auth";
import { hasRole } from "@aegispulse/ts-platform/auth";
import { DomainError } from "@aegispulse/ts-platform/errors";

/** §8.3: these routes are TENANT_ADMIN only; the tenant is the caller's own (no X-Aegis-Tenant on these routes). */
export function tenantAdmin(principal: Principal): { tenantId: string; actorId: string } {
  if (principal.kind !== "user") throw new DomainError("FORBIDDEN", "this action requires a user token");
  if (!hasRole(principal, "TENANT_ADMIN")) throw new DomainError("FORBIDDEN", "TENANT_ADMIN role required");
  return { tenantId: principal.tenantId, actorId: principal.userId };
}

export interface Page<T> {
  readonly items: readonly T[];
  readonly nextCursor: string | undefined;
}

export function encodeCursor(createdAt: string, id: string): string {
  return Buffer.from(`${createdAt}|${id}`, "utf8").toString("base64url");
}

export function decodeCursor(cursor: string): { createdAt: string; id: string } {
  const raw = Buffer.from(cursor, "base64url").toString("utf8");
  const [createdAt, id] = raw.split("|");
  if (
    createdAt === undefined ||
    id === undefined ||
    Number.isNaN(Date.parse(createdAt)) ||
    !/^[0-9a-f-]{36}$/.test(id)
  ) {
    throw new DomainError("VALIDATION_ERROR", "request failed validation", {
      details: [{ field: "cursor", message: "invalid cursor" }],
    });
  }
  return { createdAt, id };
}

/** One page of a keyset list: `rows` holds up to `limit + 1` rows, the extra one only says that more follow. */
export function pageOf<T extends { createdAt: string; id: string }>(rows: readonly T[], limit: number): Page<T> {
  if (rows.length <= limit) return { items: rows, nextCursor: undefined };
  const items = rows.slice(0, limit);
  const last = items[items.length - 1] as T;
  return { items, nextCursor: encodeCursor(last.createdAt, last.id) };
}
