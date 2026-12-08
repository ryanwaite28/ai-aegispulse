// What a connector run reads and writes (FR-CON-02/03). The due list crosses tenants through the V9 SECURITY DEFINER
// function and returns ids only; everything else runs in the connector's own tenant transaction.
import type { SqlExecutor } from "@aegispulse/ts-platform/outbox";
import type { ConnectorKind, ConnectorMapping } from "../domain/connector.js";
import type { Category } from "../domain/market-event.js";
import type { TrustLevel } from "../domain/webhook-source.js";

export interface DueConnector {
  readonly connectorId: string;
  readonly tenantId: string;
}

/** A connector as a run needs it: what to fetch, how to read it, and where the last run left off. */
export interface RunnableConnector {
  readonly id: string;
  readonly tenantId: string;
  readonly connectorKey: string;
  readonly kind: ConnectorKind;
  readonly url: string;
  readonly allowedHosts: readonly string[];
  readonly intervalMinutes: number;
  readonly category: Category;
  readonly trustLevel: TrustLevel;
  readonly mapping: ConnectorMapping | null;
  readonly etag: string | null;
  readonly lastModified: string | null;
  readonly lastItemPublishedAt: Date | null;
  readonly consecutiveFailures: number;
}

interface RunnableRow {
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
  etag: string | null;
  last_modified: string | null;
  last_item_published_at: Date | null;
  consecutive_failures: number;
}

export interface NewItem {
  readonly tenantId: string;
  readonly connectorId: string;
  readonly idempotencyKey: string;
  readonly eventId: string;
  readonly externalId: string;
  readonly publishedAt: string;
}

export interface RunSuccess {
  readonly etag: string | null;
  readonly lastModified: string | null;
  /** Never moves backwards. */
  readonly newestPublishedAt: string | undefined;
  readonly ranAt: Date;
  readonly nextRunAt: Date;
}

export class ConnectorRunRepository {
  async due(db: SqlExecutor, now: Date, limit: number): Promise<DueConnector[]> {
    const r = await db.query<{ connector_id: string; tenant_id: string }>(
      "SELECT connector_id, tenant_id FROM ingestion.due_connectors($1, $2)",
      [now, limit],
    );
    return r.rows.map((row) => ({ connectorId: row.connector_id, tenantId: row.tenant_id }));
  }

  /**
   * FR-CON-02: one run per connector across replicas. A transaction-scoped advisory lock: taken or refused at once,
   * released by the commit or rollback of the run's transaction, never left behind by a crashed process.
   */
  async tryLock(tx: SqlExecutor, connectorId: string): Promise<boolean> {
    const r = await tx.query<{ locked: boolean }>(
      "SELECT pg_try_advisory_xact_lock(hashtextextended('ingestion.connector:' || $1::text, 0)) AS locked",
      [connectorId],
    );
    return r.rows[0]?.locked === true;
  }

  /** The connector when it may run now: ACTIVE, not deleted, and due unless `force` (a manual run). */
  async runnable(
    tx: SqlExecutor,
    connectorId: string,
    now: Date,
    force: boolean,
  ): Promise<RunnableConnector | undefined> {
    const r = await tx.query<RunnableRow>(
      `SELECT id, tenant_id, connector_key, kind, url, allowed_hosts, interval_minutes, default_category, trust_level,
              mapping, etag, last_modified, last_item_published_at, consecutive_failures
         FROM ingestion.connectors
        WHERE id = $1 AND status = 'ACTIVE' AND deleted_at IS NULL AND ($3 OR next_run_at <= $2)
        FOR UPDATE`,
      [connectorId, now, force],
    );
    const row = r.rows[0];
    if (row === undefined) return undefined;
    return {
      id: row.id,
      tenantId: row.tenant_id,
      connectorKey: row.connector_key,
      kind: row.kind,
      url: row.url,
      allowedHosts: row.allowed_hosts,
      intervalMinutes: row.interval_minutes,
      category: row.default_category,
      trustLevel: row.trust_level,
      mapping: row.mapping,
      etag: row.etag,
      lastModified: row.last_modified,
      lastItemPublishedAt: row.last_item_published_at,
      consecutiveFailures: row.consecutive_failures,
    };
  }

  /** The durable dedup of feed items: true when this item is new for the tenant. */
  async insertItem(tx: SqlExecutor, item: NewItem): Promise<boolean> {
    const r = await tx.query(
      `INSERT INTO ingestion.connector_items (tenant_id, connector_id, idempotency_key, event_id, external_id, published_at)
       VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (tenant_id, idempotency_key) DO NOTHING`,
      [item.tenantId, item.connectorId, item.idempotencyKey, item.eventId, item.externalId, item.publishedAt],
    );
    return (r.rowCount ?? 0) === 1;
  }

  async recordSuccess(tx: SqlExecutor, connectorId: string, s: RunSuccess): Promise<void> {
    await tx.query(
      `UPDATE ingestion.connectors
          SET etag = $2, last_modified = $3,
              last_item_published_at = GREATEST(last_item_published_at, $4::timestamptz),
              last_run_at = $5, next_run_at = $6, consecutive_failures = 0, last_error = NULL
        WHERE id = $1`,
      [connectorId, s.etag, s.lastModified, s.newestPublishedAt ?? null, s.ranAt, s.nextRunAt],
    );
  }

  /**
   * A failed run keeps the cursor and validators and counts. FR-CON-04: the run that brings the count to `pauseAt`
   * pauses the connector (PAUSED_ERROR), in the same statement.
   */
  async recordFailure(
    tx: SqlExecutor,
    connectorId: string,
    f: { reason: string; ranAt: Date; nextRunAt: Date; pauseAt: number },
  ): Promise<{ failures: number; paused: boolean }> {
    const r = await tx.query<{ consecutive_failures: number; status: string }>(
      `UPDATE ingestion.connectors
          SET consecutive_failures = consecutive_failures + 1, last_error = $2, last_run_at = $3, next_run_at = $4,
              status = CASE WHEN consecutive_failures + 1 >= $5 THEN 'PAUSED_ERROR' ELSE status END
        WHERE id = $1 RETURNING consecutive_failures, status`,
      [connectorId, f.reason, f.ranAt, f.nextRunAt, f.pauseAt],
    );
    const row = r.rows[0];
    return { failures: row?.consecutive_failures ?? 0, paused: row?.status === "PAUSED_ERROR" };
  }
}
