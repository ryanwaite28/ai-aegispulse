// ingestion.connectors under tenant RLS (FR-CON-01): callers pass a withTenantTransaction executor.
import { DomainError } from "@aegispulse/ts-platform/errors";
import type { SqlExecutor } from "@aegispulse/ts-platform/outbox";
import type { Connector, ConnectorKind, ConnectorMapping, ConnectorStatus } from "../domain/connector.js";
import type { Category } from "../domain/market-event.js";
import type { TrustLevel } from "../domain/webhook-source.js";

interface ConnectorRow {
  id: string;
  tenant_id: string;
  connector_key: string;
  kind: ConnectorKind;
  url: string;
  allowed_hosts: string[];
  interval_minutes: number;
  default_category: Category;
  trust_level: TrustLevel;
  mapping: Record<string, string> | null;
  status: ConnectorStatus;
  last_run_at: Date | null;
  next_run_at: Date;
  consecutive_failures: number;
  last_error: string | null;
  created_at: Date;
  updated_at: Date;
}

const COLUMNS =
  "id, tenant_id, connector_key, kind, url, allowed_hosts, interval_minutes, default_category, trust_level, mapping, " +
  "status, last_run_at, next_run_at, consecutive_failures, last_error, created_at, updated_at";

// The cursor carries created_at as an ISO string (milliseconds); the column has microseconds. Paging compares at
// the cursor's precision, or the last row of a page would come back as the first of the next.
const PAGE_ORDER = "date_trunc('milliseconds', created_at), id";

function map(r: ConnectorRow): Connector {
  return {
    id: r.id,
    tenantId: r.tenant_id,
    connectorKey: r.connector_key,
    kind: r.kind,
    url: r.url,
    allowedHosts: r.allowed_hosts,
    schedule: { intervalMinutes: r.interval_minutes },
    category: r.default_category,
    trustLevel: r.trust_level,
    mapping: r.mapping,
    status: r.status,
    lastRunAt: r.last_run_at === null ? null : r.last_run_at.toISOString(),
    nextRunAt: r.next_run_at.toISOString(),
    consecutiveFailures: r.consecutive_failures,
    lastError: r.last_error,
    createdAt: r.created_at.toISOString(),
    updatedAt: r.updated_at.toISOString(),
  };
}

function isUniqueViolation(error: unknown): boolean {
  return typeof error === "object" && error !== null && (error as { code?: unknown }).code === "23505";
}

export interface NewConnector {
  readonly tenantId: string;
  readonly connectorKey: string;
  readonly kind: ConnectorKind;
  readonly url: string;
  readonly allowedHosts: readonly string[];
  readonly intervalMinutes: number;
  readonly category: Category;
  readonly trustLevel: TrustLevel;
  readonly mapping: ConnectorMapping | null;
  readonly nextRunAt: Date;
}

export interface ConnectorPatch {
  readonly url: string;
  readonly allowedHosts: readonly string[];
  readonly intervalMinutes: number;
  readonly category: Category;
  readonly trustLevel: TrustLevel;
  readonly mapping: ConnectorMapping | null;
  readonly status: ConnectorStatus;
  readonly nextRunAt: Date;
  /** A new URL is another feed: its validators and cursor do not carry over. Resuming clears the failure count. */
  readonly resetCursor: boolean;
  readonly resetFailures: boolean;
}

export class ConnectorRepository {
  async insert(tx: SqlExecutor, c: NewConnector): Promise<Connector> {
    try {
      const r = await tx.query<ConnectorRow>(
        `INSERT INTO ingestion.connectors
           (tenant_id, connector_key, kind, url, allowed_hosts, interval_minutes, default_category, trust_level, mapping, next_run_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10) RETURNING ${COLUMNS}`,
        [
          c.tenantId,
          c.connectorKey,
          c.kind,
          c.url,
          c.allowedHosts,
          c.intervalMinutes,
          c.category,
          c.trustLevel,
          c.mapping === null ? null : JSON.stringify(c.mapping),
          c.nextRunAt,
        ],
      );
      return map(r.rows[0] as ConnectorRow);
    } catch (error: unknown) {
      if (isUniqueViolation(error)) throw new DomainError("CONFLICT", "this connectorKey is already in use");
      throw error;
    }
  }

  /** Non-deleted connector by id. */
  async get(tx: SqlExecutor, id: string): Promise<Connector | undefined> {
    const r = await tx.query<ConnectorRow>(
      `SELECT ${COLUMNS} FROM ingestion.connectors WHERE id = $1 AND deleted_at IS NULL`,
      [id],
    );
    return r.rows[0] === undefined ? undefined : map(r.rows[0]);
  }

  /** Non-deleted connector by id, locked for update. */
  async lock(tx: SqlExecutor, id: string): Promise<Connector | undefined> {
    const r = await tx.query<ConnectorRow>(
      `SELECT ${COLUMNS} FROM ingestion.connectors WHERE id = $1 AND deleted_at IS NULL FOR UPDATE`,
      [id],
    );
    return r.rows[0] === undefined ? undefined : map(r.rows[0]);
  }

  async list(
    tx: SqlExecutor,
    after: { createdAt: string; id: string } | undefined,
    limit: number,
  ): Promise<Connector[]> {
    const r = await tx.query<ConnectorRow>(
      `SELECT ${COLUMNS} FROM ingestion.connectors
        WHERE deleted_at IS NULL ${after === undefined ? "" : `AND (${PAGE_ORDER}) > ($2::timestamptz, $3::uuid)`}
        ORDER BY ${PAGE_ORDER} LIMIT $1`,
      after === undefined ? [limit] : [limit, after.createdAt, after.id],
    );
    return r.rows.map(map);
  }

  async update(tx: SqlExecutor, id: string, p: ConnectorPatch): Promise<Connector> {
    const r = await tx.query<ConnectorRow>(
      `UPDATE ingestion.connectors
          SET url = $2, allowed_hosts = $3, interval_minutes = $4, default_category = $5, trust_level = $6,
              mapping = $7::jsonb, status = $8, next_run_at = $9,
              etag = CASE WHEN $10 THEN NULL ELSE etag END,
              last_modified = CASE WHEN $10 THEN NULL ELSE last_modified END,
              last_item_published_at = CASE WHEN $10 THEN NULL ELSE last_item_published_at END,
              consecutive_failures = CASE WHEN $11 THEN 0 ELSE consecutive_failures END,
              last_error = CASE WHEN $11 THEN NULL ELSE last_error END
        WHERE id = $1 RETURNING ${COLUMNS}`,
      [
        id,
        p.url,
        p.allowedHosts,
        p.intervalMinutes,
        p.category,
        p.trustLevel,
        p.mapping === null ? null : JSON.stringify(p.mapping),
        p.status,
        p.nextRunAt,
        p.resetCursor,
        p.resetFailures,
      ],
    );
    return map(r.rows[0] as ConnectorRow);
  }

  async softDelete(tx: SqlExecutor, id: string): Promise<void> {
    await tx.query("UPDATE ingestion.connectors SET deleted_at = now() WHERE id = $1 AND deleted_at IS NULL", [id]);
  }
}
