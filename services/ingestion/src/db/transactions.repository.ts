// ingestion.transaction_submissions (FR-TXN-01/06), always under the tenant's RLS (withTenantTransaction).
import type { SqlExecutor } from "@aegispulse/ts-platform/outbox";
import type { Channel } from "../domain/transaction.js";

export interface TransactionRecord {
  readonly id: string;
  readonly tenantId: string;
  readonly idempotencyKey: string;
  readonly requestSha256: string;
  readonly eventId: string;
  readonly correlationId: string;
  readonly accountId: string;
  readonly counterpartyId: string;
  readonly counterpartyName: string;
  /** NUMERIC(22,4) as text, e.g. "1250.5000". */
  readonly amount: string;
  readonly currency: string;
  readonly country: string;
  readonly channel: Channel;
  readonly occurredAt: Date;
  readonly metadata: Record<string, unknown>;
  readonly sourceFileId: string | null;
  readonly sourceRow: number | null;
  readonly submittedBy: string;
  readonly createdAt: Date;
}

export type NewTransaction = Omit<TransactionRecord, "createdAt" | "amount" | "sourceFileId" | "sourceRow"> & {
  readonly amount: string;
};

/** One row of a transaction batch file (FR-TXN-02); tenant, file and submitter are the chunk's. */
export type NewBatchRow = Omit<NewTransaction, "tenantId" | "submittedBy"> & { readonly sourceRow: number };

export interface BatchOrigin {
  readonly tenantId: string;
  readonly fileId: string;
  readonly submittedBy: string;
}

interface Row {
  id: string;
  tenant_id: string;
  idempotency_key: string;
  request_sha256: string;
  event_id: string;
  correlation_id: string;
  account_id: string;
  counterparty_id: string;
  counterparty_name: string;
  amount: string;
  currency: string;
  country: string;
  channel: Channel;
  occurred_at: Date;
  metadata: Record<string, unknown>;
  source_file_id: string | null;
  source_row: number | null;
  submitted_by: string;
  created_at: Date;
}

const COLUMNS = `id, tenant_id, idempotency_key, request_sha256, event_id, correlation_id, account_id, counterparty_id,
  counterparty_name, amount::text AS amount, currency, country, channel, occurred_at, metadata, source_file_id,
  source_row, submitted_by, created_at`;

function toRecord(r: Row): TransactionRecord {
  return {
    id: r.id,
    tenantId: r.tenant_id,
    idempotencyKey: r.idempotency_key,
    requestSha256: r.request_sha256,
    eventId: r.event_id,
    correlationId: r.correlation_id,
    accountId: r.account_id,
    counterpartyId: r.counterparty_id,
    counterpartyName: r.counterparty_name,
    amount: r.amount,
    currency: r.currency,
    country: r.country,
    channel: r.channel,
    occurredAt: r.occurred_at,
    metadata: r.metadata,
    sourceFileId: r.source_file_id,
    sourceRow: r.source_row,
    submittedBy: r.submitted_by,
    createdAt: r.created_at,
  };
}

export class TransactionRepository {
  /** Inserts unless the (tenant, idempotency key) exists; null when it does (the caller re-reads the winner). */
  async insert(tx: SqlExecutor, t: NewTransaction): Promise<TransactionRecord | null> {
    const r = await tx.query<Row>(
      `INSERT INTO ingestion.transaction_submissions
         (id, tenant_id, idempotency_key, request_sha256, event_id, correlation_id, account_id, counterparty_id,
          counterparty_name, amount, currency, country, channel, occurred_at, metadata, submitted_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::numeric,$11,$12,$13,$14,$15::jsonb,$16)
       ON CONFLICT (tenant_id, idempotency_key) DO NOTHING
       RETURNING ${COLUMNS}`,
      [
        t.id,
        t.tenantId,
        t.idempotencyKey,
        t.requestSha256,
        t.eventId,
        t.correlationId,
        t.accountId,
        t.counterpartyId,
        t.counterpartyName,
        t.amount,
        t.currency,
        t.country,
        t.channel,
        t.occurredAt,
        JSON.stringify(t.metadata),
        t.submittedBy,
      ],
    );
    const row = r.rows[0];
    return row === undefined ? null : toRecord(row);
  }

  /**
   * Inserts a chunk of batch rows in one statement. Rows whose (tenant, idempotency key) exists are left alone and
   * not returned (the caller compares their hashes).
   */
  async insertBatch(tx: SqlExecutor, origin: BatchOrigin, rows: readonly NewBatchRow[]): Promise<TransactionRecord[]> {
    if (rows.length === 0) return [];
    const r = await tx.query<Row>(
      `INSERT INTO ingestion.transaction_submissions
         (id, tenant_id, idempotency_key, request_sha256, event_id, correlation_id, account_id, counterparty_id,
          counterparty_name, amount, currency, country, channel, occurred_at, metadata, source_file_id, source_row,
          submitted_by)
       SELECT r.id, $1::uuid, r.idempotency_key, r.request_sha256, r.event_id, r.correlation_id, r.account_id,
              r.counterparty_id, r.counterparty_name, r.amount::numeric, r.currency, r.country, r.channel,
              r.occurred_at::timestamptz, r.metadata::jsonb, $2::uuid, r.source_row, $3
         FROM unnest($4::uuid[], $5::text[], $6::text[], $7::uuid[], $8::text[], $9::text[], $10::text[], $11::text[],
                     $12::text[], $13::text[], $14::text[], $15::text[], $16::text[], $17::text[], $18::int[])
              AS r(id, idempotency_key, request_sha256, event_id, correlation_id, account_id, counterparty_id,
                   counterparty_name, amount, currency, country, channel, occurred_at, metadata, source_row)
       ON CONFLICT (tenant_id, idempotency_key) DO NOTHING
       RETURNING ${COLUMNS}`,
      [
        origin.tenantId,
        origin.fileId,
        origin.submittedBy,
        rows.map((t) => t.id),
        rows.map((t) => t.idempotencyKey),
        rows.map((t) => t.requestSha256),
        rows.map((t) => t.eventId),
        rows.map((t) => t.correlationId),
        rows.map((t) => t.accountId),
        rows.map((t) => t.counterpartyId),
        rows.map((t) => t.counterpartyName),
        rows.map((t) => t.amount),
        rows.map((t) => t.currency),
        rows.map((t) => t.country),
        rows.map((t) => t.channel),
        rows.map((t) => t.occurredAt.toISOString()),
        rows.map((t) => JSON.stringify(t.metadata)),
        rows.map((t) => t.sourceRow),
      ],
    );
    return r.rows.map(toRecord);
  }

  /** idempotency key → request hash, for the keys that exist in the tenant. */
  async findHashesByIdempotencyKeys(
    tx: SqlExecutor,
    tenantId: string,
    keys: readonly string[],
  ): Promise<Map<string, string>> {
    if (keys.length === 0) return new Map();
    const r = await tx.query<{ idempotency_key: string; request_sha256: string }>(
      `SELECT idempotency_key, request_sha256 FROM ingestion.transaction_submissions
        WHERE tenant_id = $1 AND idempotency_key = ANY($2::text[])`,
      [tenantId, keys],
    );
    return new Map(r.rows.map((x) => [x.idempotency_key, x.request_sha256]));
  }

  async findByIdempotencyKey(tx: SqlExecutor, tenantId: string, key: string): Promise<TransactionRecord | null> {
    const r = await tx.query<Row>(
      `SELECT ${COLUMNS} FROM ingestion.transaction_submissions WHERE tenant_id = $1 AND idempotency_key = $2`,
      [tenantId, key],
    );
    const row = r.rows[0];
    return row === undefined ? null : toRecord(row);
  }

  async findById(tx: SqlExecutor, tenantId: string, id: string): Promise<TransactionRecord | null> {
    const r = await tx.query<Row>(
      `SELECT ${COLUMNS} FROM ingestion.transaction_submissions WHERE tenant_id = $1 AND id = $2`,
      [tenantId, id],
    );
    const row = r.rows[0];
    return row === undefined ? null : toRecord(row);
  }
}
