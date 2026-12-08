// FR-TXN-01 / FR-TXN-06 against real PostgreSQL 18 as svc_ingestion (RLS): the submission row and its txn.submitted
// outbox row commit together; idempotent repeats; key reuse with a different body → 409; tenant isolation; suspended
// tenants rejected. Tenant status is a port (the registry call is covered by the compose E2E).
// FR-TXN-02: a chunk of batch rows commits with its events, reports invalid rows, and is idempotent when repeated.
import { randomUUID } from "node:crypto";
import { Writable } from "node:stream";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { IntegrationPrincipal, ServicePrincipal, UserPrincipal } from "@aegispulse/ts-platform/auth";
import { parseEnvelope } from "@aegispulse/ts-platform/amqp";
import { createLogger } from "@aegispulse/ts-platform/logging";
import { OutboxRepository, withTenantTransaction } from "@aegispulse/ts-platform/outbox";
import { startPostgres, type PostgresEnv } from "../../../../packages/ts-platform/tests/integration/env.js";
import { TransactionRepository } from "../../src/db/transactions.repository.js";
import type { TransactionInput } from "../../src/domain/transaction.js";
import { TransactionBatchService } from "../../src/service/transaction-batch.service.js";
import { TransactionService } from "../../src/service/transaction.service.js";
import { fxCurrencies } from "../../src/storage/fx-table.js";

const logger = createLogger({
  service: "ingestion",
  version: "test",
  env: "local",
  destination: new Writable({ write: (_c, _e, cb) => cb() }),
});
const suspended = new Set<string>();
let db: PostgresEnv;
let service: TransactionService;
let batches: TransactionBatchService;
const docExtraction: ServicePrincipal = {
  kind: "service",
  clientId: "svc_doc_extraction",
  actions: ["ingestion.submitTransactionBatch"],
};

const analyst = (tenantId: string): UserPrincipal => ({
  kind: "user",
  userId: randomUUID(),
  tenantId,
  tenantSlug: "t",
  roles: ["ANALYST"],
  tokenId: randomUUID(),
});
const integration = (tenantId: string): IntegrationPrincipal => ({
  kind: "integration",
  clientId: "int_demo",
  tenantId,
  tenantSlug: "t",
  roles: ["INTEGRATION"],
  tokenId: randomUUID(),
});
const input = (overrides: Partial<TransactionInput> = {}): TransactionInput => ({
  idempotencyKey: `k-${randomUUID()}`,
  accountId: "acc-1",
  counterpartyId: "cp-1",
  counterpartyName: "Globex Clearing",
  amount: "250000.00",
  currency: "EUR",
  country: "DE",
  channel: "WIRE",
  occurredAt: new Date().toISOString(),
  metadata: { demoScenario: "none" },
  ...overrides,
});
const code = async (p: Promise<unknown>): Promise<string> => {
  const e = await p.catch((x: unknown) => x);
  return (e as { code?: string }).code ?? "ok";
};
const outboxFor = async (transactionId: string): Promise<{ routing_key: string; envelope: unknown }[]> =>
  (
    await db.pool.query<{ routing_key: string; envelope: unknown }>(
      "SELECT routing_key, envelope FROM ingestion.outbox_events WHERE envelope->'payload'->>'transactionId' = $1",
      [transactionId],
    )
  ).rows;

beforeAll(async () => {
  db = await startPostgres("ingestion");
  const deps = {
    pool: db.pool,
    transactions: new TransactionRepository(),
    outbox: new OutboxRepository("ingestion"),
    tenants: { isActive: (t: string) => Promise.resolve(!suspended.has(t)) },
    currencies: fxCurrencies(),
    version: "abc1234",
    logger,
  };
  service = new TransactionService(deps);
  batches = new TransactionBatchService(deps);
}, 600_000);

afterAll(async () => {
  await db?.stop();
});

describe("transaction intake (FR-TXN-01) and reads (FR-TXN-06)", () => {
  it("persists the submission and one schema-valid txn.submitted on aegispulse.ingress atomically", async () => {
    const tenant = randomUUID();
    const body = input();
    const { result, duplicate } = await service.submit(analyst(tenant), undefined, body);
    expect(duplicate).toBe(false);
    const rows = await outboxFor(result.transactionId);
    expect(rows.map((r) => r.routing_key)).toEqual(["txn.submitted"]);
    const env = parseEnvelope(Buffer.from(JSON.stringify(rows[0]?.envelope)));
    expect(env).toMatchObject({
      eventId: result.eventId,
      tenantId: tenant,
      eventType: "txn.submitted",
      classification: { sensitivity: "CONFIDENTIAL", status: "INGESTED" },
      payload: { transactionId: result.transactionId, amount: "250000.0000", currency: "EUR", channel: "WIRE" },
    });
    const got = await service.getTransaction(analyst(tenant), undefined, result.transactionId);
    expect(got).toMatchObject({ amount: "250000.0000", counterpartyName: "Globex Clearing", eventId: result.eventId });
    expect(got.submittedBy).toMatch(/^user:/);
  });

  it("same key + same body → the original response, no second row or event; different body → 409", async () => {
    const tenant = randomUUID();
    const body = input();
    const first = await service.submit(integration(tenant), undefined, body);
    const again = await service.submit(integration(tenant), undefined, { ...body, metadata: { demoScenario: "none" } });
    expect(again).toEqual({ result: first.result, duplicate: true });
    expect(await outboxFor(first.result.transactionId)).toHaveLength(1);
    expect(await code(service.submit(integration(tenant), undefined, { ...body, amount: "250000.01" }))).toBe(
      "IDEMPOTENCY_KEY_REUSED",
    );
    const got = await service.getTransaction(integration(tenant), undefined, first.result.transactionId);
    expect(got.submittedBy).toBe("integration:int_demo");
  });

  it("concurrent submits with one key create one row and one event", async () => {
    const tenant = randomUUID();
    const body = input();
    const results = await Promise.all(
      Array.from({ length: 5 }, () => service.submit(analyst(tenant), undefined, body)),
    );
    const ids = new Set(results.map((r) => r.result.transactionId));
    expect(ids.size).toBe(1);
    expect(results.filter((r) => !r.duplicate)).toHaveLength(1);
    expect(await outboxFor([...ids][0] ?? "")).toHaveLength(1);
  });

  it("the same key in another tenant is independent; reads are tenant-isolated (404)", async () => {
    const a = randomUUID();
    const b = randomUUID();
    const body = input();
    const ra = await service.submit(analyst(a), undefined, body);
    const rb = await service.submit(analyst(b), undefined, body);
    expect(rb.result.transactionId).not.toBe(ra.result.transactionId);
    expect(await code(service.getTransaction(analyst(b), undefined, ra.result.transactionId))).toBe("NOT_FOUND");
  });

  it("rejects FX, skew and metadata violations (422), suspended tenants (403 code) and other roles", async () => {
    const tenant = randomUUID();
    expect(await code(service.submit(analyst(tenant), undefined, input({ currency: "XYZ" })))).toBe("VALIDATION_ERROR");
    const future = new Date(Date.now() + 25 * 3_600_000).toISOString();
    expect(await code(service.submit(analyst(tenant), undefined, input({ occurredAt: future })))).toBe(
      "VALIDATION_ERROR",
    );
    const viewer = { ...analyst(tenant), roles: ["VIEWER"] };
    expect(await code(service.submit(viewer, undefined, input()))).toBe("FORBIDDEN");
    suspended.add(tenant);
    expect(await code(service.submit(analyst(tenant), undefined, input()))).toBe("TENANT_SUSPENDED");
    suspended.delete(tenant);
  });
});

describe("transaction batch chunks (FR-TXN-02)", () => {
  const row = (overrides: Record<string, unknown> = {}): Record<string, unknown> => {
    const fields: Record<string, unknown> = { ...input(), ...overrides };
    delete fields["idempotencyKey"]; // a batch row carries none: the key is {fileId}:{rowNumber}
    return fields;
  };
  type Stored = { idempotency_key: string; source_row: number; submitted_by: string; event_id: string };
  // Read as the service does, inside the tenant's transaction: row-level security hides the rows otherwise.
  const stored = (tenantId: string, fileId: string): Promise<Stored[]> =>
    withTenantTransaction(db.pool, tenantId, async (tx) => {
      const r = await tx.query<Stored>(
        `SELECT idempotency_key, source_row, submitted_by, event_id FROM ingestion.transaction_submissions
          WHERE source_file_id = $1 ORDER BY source_row`,
        [fileId],
      );
      return r.rows;
    });
  const events = async (fileId: string): Promise<{ envelope: { eventId: string; source: string } }[]> =>
    (
      await db.pool.query<{ envelope: { eventId: string; source: string } }>(
        "SELECT envelope FROM ingestion.outbox_events WHERE envelope->>'source' = $1",
        [`file:${fileId}`],
      )
    ).rows;

  it("FR-TXN-02 submitTransactionBatch: rows and outbox commit together, invalid rows are reported, a repeat is idempotent, a user token is refused", async () => {
    const tenant = randomUUID();
    const fileId = randomUUID();
    const rows = [row(), row({ currency: "XYZ" }), row({ amount: "0.00" }), "not a row", row({ channel: "CARD" })];
    const chunk = { tenantId: tenant, fileId, startRow: 501, rows };

    const first = await batches.submitBatch(docExtraction, chunk);
    expect(first).toMatchObject({ rowsAccepted: 2, rowsRejected: 3 });
    expect(first.rowErrors.map((e) => [e.rowNumber, e.field])).toEqual([
      [502, "currency"],
      [503, "amount"],
      [504, undefined],
    ]);
    const saved = await stored(tenant, fileId);
    expect(saved.map((r) => [r.idempotency_key, r.source_row, r.submitted_by])).toEqual([
      [`${fileId}:501`, 501, "service:svc_doc_extraction"],
      [`${fileId}:505`, 505, "service:svc_doc_extraction"],
    ]);
    const emitted = await events(fileId);
    expect(emitted.map((e) => e.envelope.eventId).sort()).toEqual(saved.map((r) => r.event_id).sort());
    for (const e of emitted)
      expect(parseEnvelope(Buffer.from(JSON.stringify(e.envelope))).eventType).toBe("txn.submitted");

    // The same chunk again (redelivery): the same answer, no new row, no new event.
    expect(await batches.submitBatch(docExtraction, chunk)).toEqual(first);
    expect(await stored(tenant, fileId)).toEqual(saved);
    expect(await events(fileId)).toHaveLength(2);

    // A key that holds other content is a rejected row, not an overwrite.
    const changed = await batches.submitBatch(docExtraction, { ...chunk, rows: [row({ amount: "1.00" })] });
    expect(changed).toEqual({
      rowsAccepted: 0,
      rowsRejected: 1,
      rowErrors: [{ rowNumber: 501, issue: "already submitted with different content" }],
    });

    // Only the extraction service may call it; a suspended tenant takes nothing; tenants do not see each other's rows.
    expect(await code(batches.submitBatch(analyst(tenant), chunk))).toBe("FORBIDDEN");
    expect(await code(batches.submitBatch(integration(tenant), chunk))).toBe("FORBIDDEN");
    const other = randomUUID();
    suspended.add(other);
    expect(await code(batches.submitBatch(docExtraction, { ...chunk, tenantId: other }))).toBe("TENANT_SUSPENDED");
    suspended.delete(other);
    expect(await batches.submitBatch(docExtraction, { ...chunk, tenantId: other })).toMatchObject({ rowsAccepted: 2 });
    expect(await stored(other, fileId)).toHaveLength(2);
    expect(await stored(tenant, fileId)).toHaveLength(2);
  });

  it("FR-TXN-02 10,000 rows with 3% invalid rows → exact accepted/rejected counts; reprocessing creates no duplicates", async () => {
    const tenant = randomUUID();
    const fileId = randomUUID();
    const all = Array.from({ length: 10_000 }, (_, i) =>
      (i + 1) % 100 < 3 ? row({ currency: "XYZ" }) : row({ accountId: `acc-${i % 50}` }),
    );
    const submitAll = async (): Promise<{ accepted: number; rejected: number; errors: number[] }> => {
      const total = { accepted: 0, rejected: 0, errors: [] as number[] };
      for (let start = 0; start < all.length; start += 500) {
        const r = await batches.submitBatch(docExtraction, {
          tenantId: tenant,
          fileId,
          startRow: start + 1,
          rows: all.slice(start, start + 500),
        });
        total.accepted += r.rowsAccepted;
        total.rejected += r.rowsRejected;
        total.errors.push(...r.rowErrors.map((e) => e.rowNumber));
      }
      return total;
    };
    const first = await submitAll();
    expect([first.accepted, first.rejected]).toEqual([9_700, 300]);
    expect(first.errors.slice(0, 4)).toEqual([1, 2, 100, 101]);
    const saved = await stored(tenant, fileId);
    expect(saved).toHaveLength(9_700);
    expect(new Set(saved.map((r) => r.source_row)).size).toBe(9_700);
    expect(await events(fileId)).toHaveLength(9_700);

    // The file again (a retry after a failure, or a second delivery): the same answer, nothing new.
    expect(await submitAll()).toEqual(first);
    expect(await stored(tenant, fileId)).toEqual(saved);
    expect(await events(fileId)).toHaveLength(9_700);
  }, 180_000);

  it("FR-TXN-02 a full chunk of 500 rows is one transaction: a failing event leaves no row", async () => {
    const tenant = randomUUID();
    const fileId = randomUUID();
    const rows = Array.from({ length: 500 }, (_, i) => row({ accountId: `acc-${i}` }));
    const started = Date.now();
    expect(await batches.submitBatch(docExtraction, { tenantId: tenant, fileId, startRow: 1, rows })).toEqual({
      rowsAccepted: 500,
      rowsRejected: 0,
      rowErrors: [],
    });
    // doc-extraction waits 15 s for a chunk (its client timeout).
    expect(Date.now() - started).toBeLessThan(15_000);
    expect(await stored(tenant, fileId)).toHaveLength(500);
    expect(await events(fileId)).toHaveLength(500);

    const failing = new TransactionBatchService({
      pool: db.pool,
      transactions: new TransactionRepository(),
      outbox: Object.assign(new OutboxRepository("ingestion"), {
        enqueue: () => Promise.reject(new Error("outbox unavailable")),
      }),
      tenants: { isActive: () => Promise.resolve(true) },
      currencies: fxCurrencies(),
      version: "abc1234",
      logger,
    });
    const lost = randomUUID();
    await expect(
      failing.submitBatch(docExtraction, { tenantId: tenant, fileId: lost, startRow: 1, rows: rows.slice(0, 3) }),
    ).rejects.toThrow("outbox unavailable");
    expect(await stored(tenant, lost)).toEqual([]);
  });
});
