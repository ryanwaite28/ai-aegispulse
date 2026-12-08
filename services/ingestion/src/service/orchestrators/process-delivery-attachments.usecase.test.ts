import { createHash } from "node:crypto";
import { Writable } from "node:stream";
import { describe, expect, it } from "vitest";
import { PermanentError, TransientError } from "@aegispulse/ts-platform/errors";
import { createLogger } from "@aegispulse/ts-platform/logging";
import type { SqlClient, SqlPool } from "@aegispulse/ts-platform/outbox";
import type { AttachmentNote } from "../../domain/attachments.js";
import type { DeliveryForAttachments, WebhookDeliveryRepository } from "../../db/webhook-deliveries.repository.js";
import {
  ProcessDeliveryAttachmentsUseCase,
  type RemoteFileRequest,
  type RemoteFilesPort,
} from "./process-delivery-attachments.usecase.js";

const TENANT = "0193f0a0-0000-7000-8000-000000000001";
const DELIVERY = "0193f0a0-0000-7000-8000-0000000000d1";
const KEY = `raw/webhooks/${TENANT}/2026/12/08/${DELIVERY}.json`;

const client: SqlClient = { query: () => Promise.resolve({ rows: [], rowCount: 0 }), release: () => undefined };
const pool: SqlPool = { query: client.query, connect: () => Promise.resolve(client) };
const logger = createLogger({
  service: "ingestion",
  version: "test",
  env: "test",
  destination: new Writable({ write: (_chunk, _encoding, done) => done() }),
});

function event(attachments: unknown): Buffer {
  return Buffer.from(
    JSON.stringify({
      externalId: "ext-1",
      category: "REGULATION_PUBLISHED",
      title: "A rule",
      publishedAt: "2026-12-08T10:00:00Z",
      ...(attachments === undefined ? {} : { attachments }),
    }),
  );
}

const attachment = (
  host: string,
  name: string,
  contentType = "application/pdf",
): { url: string; filename: string; contentType: string } => ({
  url: `https://${host}/docs/${name}?sig=secret`,
  filename: name,
  contentType,
});

class Deliveries {
  notes: AttachmentNote[] = [];
  writes = 0;
  constructor(
    private readonly body: Buffer | undefined,
    private readonly allowed: readonly string[] = ["files.example.org"],
    private readonly sha256?: string,
  ) {}

  findForAttachments(_tx: unknown, rawStorageKey: string): Promise<DeliveryForAttachments | undefined> {
    if (this.body === undefined || rawStorageKey !== KEY) return Promise.resolve(undefined);
    return Promise.resolve({
      id: DELIVERY,
      rawStorageKey: KEY,
      rawSha256: this.sha256 ?? createHash("sha256").update(this.body).digest("hex"),
      correlationId: "corr-1",
      attachmentNotes: this.notes,
      allowedAttachmentHosts: this.allowed,
    });
  }

  setAttachmentNotes(_tx: unknown, id: string, notes: readonly AttachmentNote[]): Promise<void> {
    expect(id).toBe(DELIVERY);
    this.notes = [...notes];
    this.writes += 1;
    return Promise.resolve();
  }
}

class Files implements RemoteFilesPort {
  readonly requests: RemoteFileRequest[] = [];
  constructor(private readonly answer: (r: RemoteFileRequest) => { fileId: string } | { refused: string }) {}

  register(request: RemoteFileRequest): Promise<{ fileId: string } | { refused: string }> {
    this.requests.push(request);
    try {
      return Promise.resolve(this.answer(request));
    } catch (error: unknown) {
      return Promise.reject(error instanceof Error ? error : new Error("unexpected"));
    }
  }
}

function usecase(deliveries: Deliveries, files: Files, body?: Buffer): ProcessDeliveryAttachmentsUseCase {
  return new ProcessDeliveryAttachmentsUseCase({
    pool,
    deliveries: deliveries as unknown as WebhookDeliveryRepository,
    raw: { read: () => (body === undefined ? Promise.reject(new Error("gone")) : Promise.resolve(body)) },
    files,
    logger,
  });
}

const input = { tenantId: TENANT, rawStorageKey: KEY };

describe("ProcessDeliveryAttachmentsUseCase", () => {
  it("FR-WHK-06 an allowlisted attachment is requested from Files; any other host is noted attachment_rejected and never requested", async () => {
    const body = event([attachment("files.example.org", "a.pdf"), attachment("evil.example.net", "b.pdf")]);
    const deliveries = new Deliveries(body);
    const files = new Files(() => ({ fileId: "file-1" }));

    const result = await usecase(deliveries, files, body).process(input);

    expect(result).toEqual({ outcome: "DONE", registered: 1, rejected: 1, failed: 0 });
    expect(files.requests).toEqual([
      {
        tenantId: TENANT,
        url: "https://files.example.org/docs/a.pdf?sig=secret",
        allowedHosts: ["files.example.org"],
        filename: "a.pdf",
        contentType: "application/pdf",
        idempotencyKey: `attachment:${DELIVERY}:0`,
      },
    ]);
    expect(deliveries.notes).toEqual([
      { index: 0, host: "files.example.org", filename: "a.pdf", status: "registered", fileId: "file-1" },
      {
        index: 1,
        host: "evil.example.net",
        filename: "b.pdf",
        status: "attachment_rejected",
        reason: "HOST_NOT_ALLOWED",
      },
    ]);
    expect(JSON.stringify(deliveries.notes)).not.toContain("sig=secret"); // a note never holds the URL
  });

  it("FR-WHK-06 a refusal by Files is noted as failed with its reason, and the other attachments are still handled", async () => {
    const body = event([
      attachment("files.example.org", "big.pdf"),
      attachment("files.example.org", "ok.pdf", "Application/PDF; qs=1"),
      attachment("files.example.org", "tool.exe", "application/x-msdownload"),
    ]);
    const deliveries = new Deliveries(body);
    const files = new Files((r) => (r.filename === "big.pdf" ? { refused: "FILE_TOO_LARGE" } : { fileId: "file-2" }));

    const result = await usecase(deliveries, files, body).process(input);

    expect(result).toEqual({ outcome: "DONE", registered: 1, rejected: 0, failed: 2 });
    expect(deliveries.notes.map((n) => [n.index, n.status, "reason" in n ? n.reason : n.fileId])).toEqual([
      [0, "failed", "FILE_TOO_LARGE"],
      [1, "registered", "file-2"],
      [2, "failed", "FILE_TYPE_NOT_ALLOWED"], // a type no file may have is never requested
    ]);
    expect(files.requests.map((r) => [r.filename, r.contentType])).toEqual([
      ["big.pdf", "application/pdf"],
      ["ok.pdf", "application/pdf"],
    ]);
  });

  it("FR-WHK-06 when Files cannot answer, what was settled is kept and the error is passed on; the retry asks only for the rest, with the same keys", async () => {
    const body = event([
      attachment("files.example.org", "a.pdf"),
      attachment("files.example.org", "b.pdf"),
      attachment("other.example.net", "c.pdf"),
    ]);
    const deliveries = new Deliveries(body);
    let down = true;
    const files = new Files((r) => {
      if (r.filename === "b.pdf" && down) throw new TransientError("DEPENDENCY_UNAVAILABLE", "files is down");
      return { fileId: `file-${r.filename}` };
    });
    const attachments = usecase(deliveries, files, body);

    await expect(attachments.process(input)).rejects.toBeInstanceOf(TransientError);
    expect(deliveries.notes.map((n) => [n.index, n.status])).toEqual([[0, "registered"]]);

    down = false;
    const retried = await attachments.process(input);
    expect(retried).toEqual({ outcome: "DONE", registered: 2, rejected: 1, failed: 0 });
    expect(files.requests.map((r) => r.idempotencyKey)).toEqual([
      `attachment:${DELIVERY}:0`,
      `attachment:${DELIVERY}:1`,
      `attachment:${DELIVERY}:1`,
    ]);

    const again = await attachments.process(input); // redelivery after completion: nothing is asked or written
    expect(again).toEqual({ outcome: "ALREADY_DONE", registered: 2, rejected: 1, failed: 0 });
    expect(files.requests).toHaveLength(3);
    expect(deliveries.writes).toBe(2);
  });

  it("FR-WHK-06 a delivery without attachments, and an event that no delivery produced, ask for nothing", async () => {
    const plain = event(undefined);
    const files = new Files(() => ({ fileId: "never" }));
    const deliveries = new Deliveries(plain);
    expect((await usecase(deliveries, files, plain).process(input)).outcome).toBe("NO_ATTACHMENTS");
    expect((await usecase(new Deliveries(undefined), files, plain).process(input)).outcome).toBe("NO_DELIVERY");
    expect(files.requests).toEqual([]);
    expect(deliveries.writes).toBe(0);
  });

  it("FR-WHK-06 a stored body that is not what the delivery recorded is never acted on", async () => {
    const body = event([attachment("files.example.org", "a.pdf")]);
    const files = new Files(() => ({ fileId: "never" }));

    const tampered = usecase(new Deliveries(body, ["files.example.org"], "0".repeat(64)), files, body);
    await expect(tampered.process(input)).rejects.toBeInstanceOf(PermanentError);

    const unreadable = usecase(new Deliveries(body), files, undefined);
    await expect(unreadable.process(input)).rejects.toBeInstanceOf(TransientError);
    expect(files.requests).toEqual([]);
  });
});
