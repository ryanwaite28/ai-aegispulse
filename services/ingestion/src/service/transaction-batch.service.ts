// Batch intake (FR-TXN-02; spec FR-TXN-02-transaction-batch-files). One call per chunk of a transaction batch file,
// from doc-extraction with its SERVICE token.
// - every row is judged by the FR-TXN-01 shape and rules; an invalid row is a result (rowErrors), not a request error;
// - the valid rows and their txn.submitted outbox rows commit in one tenant transaction;
// - the row key is {fileId}:{rowNumber}: a repeated chunk (redelivery, retry) inserts nothing and counts its rows as
//   accepted again, so a retried file ends with the same counts.
import type { Principal } from "@aegispulse/ts-platform/auth";
import { DomainError } from "@aegispulse/ts-platform/errors";
import { uuidv7 } from "@aegispulse/ts-platform/ids";
import { withTenantTransaction } from "@aegispulse/ts-platform/outbox";
import {
  differentContent,
  judgeRow,
  rowKey,
  type AcceptedRow,
  type RowError,
  type RowVerdict,
} from "../domain/transaction-batch.js";
import type { NewBatchRow } from "../db/transactions.repository.js";
import { txnSubmitted } from "./events.js";
import type { TransactionServiceDeps } from "./transaction.service.js";

export interface TransactionBatchInput {
  readonly tenantId: string;
  readonly fileId: string;
  readonly startRow: number;
  readonly rows: readonly unknown[];
}

export interface TransactionBatchResult {
  readonly rowsAccepted: number;
  readonly rowsRejected: number;
  readonly rowErrors: readonly RowError[];
}

export class TransactionBatchService {
  private readonly now: () => Date;

  constructor(private readonly deps: TransactionServiceDeps) {
    this.now = deps.now ?? ((): Date => new Date());
  }

  async submitBatch(principal: Principal, input: TransactionBatchInput): Promise<TransactionBatchResult> {
    if (principal.kind !== "service") {
      throw new DomainError("FORBIDDEN", "this action is for the document extraction service");
    }
    if (!(await this.deps.tenants.isActive(input.tenantId))) {
      throw new DomainError("TENANT_SUSPENDED", "tenant is suspended or deactivated");
    }
    const now = this.now();
    const verdicts: RowVerdict[] = input.rows.map((row, i) =>
      judgeRow(input.fileId, input.startRow + i, row, now, this.deps.currencies),
    );
    const valid = verdicts.filter((v): v is AcceptedRow => v.ok);
    const origin = { tenantId: input.tenantId, fileId: input.fileId, submittedBy: `service:${principal.clientId}` };
    const { created, conflicts } = await this.store(origin, valid);
    const rowErrors = [...verdicts.flatMap((v) => (v.ok ? [] : v.errors)), ...conflicts].sort(
      (a, b) => a.rowNumber - b.rowNumber,
    );
    const rowsRejected = verdicts.length - valid.length + conflicts.length;
    this.deps.logger.info(
      {
        tenantId: input.tenantId,
        fileId: input.fileId,
        startRow: input.startRow,
        rows: verdicts.length,
        created,
        rowsRejected,
      },
      "transaction.batch.submitted",
    );
    return { rowsAccepted: verdicts.length - rowsRejected, rowsRejected, rowErrors };
  }

  /** Inserts the valid rows with their events; returns how many were new and which keys hold other content. */
  private async store(
    origin: { tenantId: string; fileId: string; submittedBy: string },
    valid: readonly AcceptedRow[],
  ): Promise<{ created: number; conflicts: RowError[] }> {
    if (valid.length === 0) return { created: 0, conflicts: [] };
    const rows: NewBatchRow[] = valid.map((v) => {
      const eventId = uuidv7();
      return {
        id: uuidv7(),
        idempotencyKey: v.input.idempotencyKey,
        requestSha256: v.requestSha256,
        eventId,
        // One correlation per transaction: the rows of a file are separate business events.
        correlationId: `corr-${eventId}`,
        accountId: v.input.accountId,
        counterpartyId: v.input.counterpartyId,
        counterpartyName: v.input.counterpartyName,
        amount: v.input.amount,
        currency: v.input.currency,
        country: v.input.country,
        channel: v.input.channel,
        occurredAt: new Date(v.input.occurredAt),
        metadata: { ...(v.input.metadata ?? {}) },
        sourceRow: v.rowNumber,
      };
    });
    return withTenantTransaction(this.deps.pool, origin.tenantId, async (tx) => {
      const inserted = await this.deps.transactions.insertBatch(tx, origin, rows);
      for (const record of inserted) {
        await this.deps.outbox.enqueue(
          tx,
          txnSubmitted({
            version: this.deps.version,
            tenantId: origin.tenantId,
            eventId: record.eventId,
            correlationId: record.correlationId,
            transaction: record,
            source: `file:${origin.fileId}`,
          }),
        );
      }
      const created = new Set(inserted.map((r) => r.idempotencyKey));
      const repeated = valid.filter((v) => !created.has(v.input.idempotencyKey));
      const hashes = await this.deps.transactions.findHashesByIdempotencyKeys(
        tx,
        origin.tenantId,
        repeated.map((v) => rowKey(origin.fileId, v.rowNumber)),
      );
      const conflicts = repeated
        .filter((v) => hashes.get(v.input.idempotencyKey) !== v.requestSha256)
        .map((v) => differentContent(v.rowNumber));
      return { created: inserted.length, conflicts };
    });
  }
}
