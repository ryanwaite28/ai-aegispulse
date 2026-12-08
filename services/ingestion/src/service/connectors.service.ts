// Connector management (FR-CON-01): TENANT_ADMIN of its own tenant registers, lists, changes, enables, disables and
// soft-deletes feed connectors. Running them is RunConnectorUseCase (FR-CON-02..04).
import type { Principal } from "@aegispulse/ts-platform/auth";
import { hasRole } from "@aegispulse/ts-platform/auth";
import { DomainError } from "@aegispulse/ts-platform/errors";
import type { IdempotencyRepository } from "@aegispulse/ts-platform/idempotency";
import { sha256Hex } from "@aegispulse/ts-platform/idempotency";
import type { Logger } from "@aegispulse/ts-platform/logging";
import type { OutboxRepository } from "@aegispulse/ts-platform/outbox";
import { withTenantTransaction, type SqlPool } from "@aegispulse/ts-platform/outbox";
import type { ConnectorRepository } from "../db/connectors.repository.js";
import {
  checkInterval,
  checkMapping,
  feedTarget,
  nextRunAfterUpdate,
  type Connector,
  type ConnectorKind,
  type ConnectorMapping,
} from "../domain/connector.js";
import type { Category } from "../domain/market-event.js";
import type { TrustLevel } from "../domain/webhook-source.js";
import { sourceTrustChanged } from "./events.js";

export interface CreateConnectorInput {
  readonly connectorKey: string;
  readonly kind: ConnectorKind;
  readonly url: string;
  readonly schedule: { readonly intervalMinutes: number };
  readonly category: Category;
  readonly trustLevel?: TrustLevel | undefined;
  readonly mapping?: ConnectorMapping | undefined;
}

export interface UpdateConnectorInput {
  readonly connectorId: string;
  readonly url?: string | undefined;
  readonly schedule?: { readonly intervalMinutes: number } | undefined;
  readonly category?: Category | undefined;
  readonly trustLevel?: TrustLevel | undefined;
  readonly mapping?: ConnectorMapping | undefined;
  readonly status?: "ACTIVE" | "DISABLED" | undefined;
}

export interface ConnectorPage {
  readonly items: readonly Connector[];
  readonly nextCursor: string | undefined;
}

export interface ConnectorServiceDeps {
  readonly pool: SqlPool;
  readonly connectors: ConnectorRepository;
  readonly outbox: OutboxRepository;
  readonly idempotency: IdempotencyRepository;
  readonly version: string;
  readonly logger: Logger;
  readonly now?: () => Date;
}

const DEFAULT_LIMIT = 25;

export class ConnectorService {
  private readonly now: () => Date;

  constructor(private readonly deps: ConnectorServiceDeps) {
    this.now = deps.now ?? ((): Date => new Date());
  }

  async create(
    principal: Principal,
    idempotencyKey: string | undefined,
    input: CreateConnectorInput,
  ): Promise<Connector> {
    const { tenantId, actorId } = tenantAdmin(principal);
    const target = feedTarget(input.url);
    const mapping = checkMapping(input.kind, input.mapping);
    const intervalMinutes = checkInterval(input.schedule.intervalMinutes);
    return withTenantTransaction(this.deps.pool, tenantId, async (tx) => {
      const idem =
        idempotencyKey === undefined
          ? undefined
          : {
              tenantId,
              scope: "createConnector",
              key: idempotencyKey,
              requestSha256: sha256Hex(JSON.stringify(input)),
            };
      if (idem !== undefined) {
        const decision = await this.deps.idempotency.begin(tx, idem);
        if (decision.kind === "replay") return decision.body as Connector;
      }
      const created = await this.deps.connectors.insert(tx, {
        tenantId,
        connectorKey: input.connectorKey,
        kind: input.kind,
        url: target.url,
        allowedHosts: target.allowedHosts,
        intervalMinutes,
        category: input.category,
        trustLevel: input.trustLevel ?? "UNTRUSTED",
        mapping,
        nextRunAt: this.now(), // due at the next poll
      });
      if (idem !== undefined) await this.deps.idempotency.complete(tx, idem, 201, created);
      this.deps.logger.info(
        { tenantId, connectorId: created.id, kind: created.kind, host: target.allowedHosts[0], actorId },
        "connector.created",
      );
      return created;
    });
  }

  async list(
    principal: Principal,
    query: { limit?: number | undefined; cursor?: string | undefined },
  ): Promise<ConnectorPage> {
    const { tenantId } = tenantAdmin(principal);
    const limit = query.limit ?? DEFAULT_LIMIT;
    const after = query.cursor === undefined ? undefined : decodeCursor(query.cursor);
    return withTenantTransaction(this.deps.pool, tenantId, async (tx) => {
      const rows = await this.deps.connectors.list(tx, after, limit + 1);
      if (rows.length <= limit) return { items: rows, nextCursor: undefined };
      const page = rows.slice(0, limit);
      const last = page[page.length - 1] as Connector;
      return { items: page, nextCursor: encodeCursor(last.createdAt, last.id) };
    });
  }

  async update(
    principal: Principal,
    idempotencyKey: string | undefined,
    input: UpdateConnectorInput,
  ): Promise<Connector> {
    const { tenantId, actorId } = tenantAdmin(principal);
    const target = input.url === undefined ? undefined : feedTarget(input.url);
    const intervalMinutes = input.schedule === undefined ? undefined : checkInterval(input.schedule.intervalMinutes);
    return withTenantTransaction(this.deps.pool, tenantId, async (tx) => {
      const idem =
        idempotencyKey === undefined
          ? undefined
          : {
              tenantId,
              scope: "updateConnector",
              key: idempotencyKey,
              requestSha256: sha256Hex(JSON.stringify(input)),
            };
      if (idem !== undefined) {
        const decision = await this.deps.idempotency.begin(tx, idem);
        if (decision.kind === "replay") return decision.body as Connector;
      }
      const current = await this.deps.connectors.lock(tx, input.connectorId);
      if (current === undefined) throw notFound();
      // A DISABLED or PAUSED_ERROR connector keeps its state unless the caller sets one.
      const status = input.status ?? current.status;
      const url = target?.url ?? current.url;
      const interval = intervalMinutes ?? current.schedule.intervalMinutes;
      const updated = await this.deps.connectors.update(tx, current.id, {
        url,
        allowedHosts: target?.allowedHosts ?? current.allowedHosts,
        intervalMinutes: interval,
        category: input.category ?? current.category,
        trustLevel: input.trustLevel ?? current.trustLevel,
        mapping: input.mapping === undefined ? current.mapping : checkMapping(current.kind, input.mapping),
        status,
        nextRunAt: nextRunAfterUpdate(current, { status, url, intervalMinutes: interval }, this.now()),
        resetCursor: url !== current.url,
        resetFailures: status === "ACTIVE" && current.status !== "ACTIVE",
      });
      if (updated.trustLevel !== current.trustLevel) {
        // The same audit event as for a webhook source: a connector's trust level decides final_severity as well.
        await this.deps.outbox.enqueue(
          tx,
          sourceTrustChanged({
            version: this.deps.version,
            tenantId,
            sourceId: current.id,
            sourceKey: current.connectorKey,
            before: current.trustLevel,
            after: updated.trustLevel,
            actorId,
          }),
        );
        this.deps.logger.info(
          { tenantId, connectorId: current.id, before: current.trustLevel, after: updated.trustLevel, actorId },
          "connector.trust_changed",
        );
      }
      if (idem !== undefined) await this.deps.idempotency.complete(tx, idem, 200, updated);
      this.deps.logger.info(
        { tenantId, connectorId: current.id, status: updated.status, actorId },
        "connector.updated",
      );
      return updated;
    });
  }

  async remove(principal: Principal, connectorId: string): Promise<void> {
    const { tenantId, actorId } = tenantAdmin(principal);
    await withTenantTransaction(this.deps.pool, tenantId, async (tx) => {
      const current = await this.deps.connectors.lock(tx, connectorId);
      if (current === undefined) throw notFound();
      await this.deps.connectors.softDelete(tx, current.id);
      this.deps.logger.info({ tenantId, connectorId: current.id, actorId }, "connector.deleted");
    });
  }
}

/** §8.3: these routes are TENANT_ADMIN only; the tenant is the caller's own. */
function tenantAdmin(principal: Principal): { tenantId: string; actorId: string } {
  if (principal.kind !== "user") throw new DomainError("FORBIDDEN", "this action requires a user token");
  if (!hasRole(principal, "TENANT_ADMIN")) throw new DomainError("FORBIDDEN", "TENANT_ADMIN role required");
  return { tenantId: principal.tenantId, actorId: principal.userId };
}

function notFound(): DomainError {
  return new DomainError("NOT_FOUND", "connector not found");
}

function encodeCursor(createdAt: string, id: string): string {
  return Buffer.from(`${createdAt}|${id}`, "utf8").toString("base64url");
}

function decodeCursor(cursor: string): { createdAt: string; id: string } {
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
