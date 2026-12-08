// FR-WHK-06: the attachments of an accepted webhook delivery. For each attachment whose host is on the source's
// allowedAttachmentHosts, Files is asked to register the remote file (it fetches under the SSRF guard, FR-FILE-11);
// every other attachment is noted as attachment_rejected and never requested. The result per attachment is written to
// the delivery's attachment_notes.
//
// It runs after the delivery, never inside the webhook request (NFR-01), and may run any number of times for the same
// delivery (NFR-02): an attachment that already has a note is left alone, and the request to Files carries a key
// derived from the delivery and the attachment's position, so a repeat registers no second file.
import { createHash } from "node:crypto";
import { PermanentError, TransientError } from "@aegispulse/ts-platform/errors";
import type { Logger } from "@aegispulse/ts-platform/logging";
import { withTenantTransaction, type SqlPool } from "@aegispulse/ts-platform/outbox";
import {
  attachmentIdempotencyKey,
  declaredContentType,
  planAttachments,
  type AttachmentContentType,
  type AttachmentDescriptor,
  type AttachmentNote,
  type AttachmentPlan,
} from "../../domain/attachments.js";
import { marketEventV1 } from "../../domain/market-event.js";
import type { DeliveryForAttachments, WebhookDeliveryRepository } from "../../db/webhook-deliveries.repository.js";

/** Reads a stored raw webhook body (raw/webhooks/…, the ingestion identity's own prefix). */
export interface RawBodyReader {
  read(key: string): Promise<Buffer>;
}

export interface RemoteFileRequest {
  readonly tenantId: string;
  readonly url: string;
  readonly allowedHosts: readonly string[];
  readonly filename: string;
  readonly contentType: AttachmentContentType;
  readonly idempotencyKey: string;
}

/**
 * files.registerRemoteFile with sourceType WEBHOOK_ATTACHMENT. A refusal that a retry cannot change (the guard, the
 * size, the type, the quota, a suspended tenant) is an answer, with its stable reason. Anything a retry may fix is
 * thrown as TransientError.
 */
export interface RemoteFilesPort {
  register(request: RemoteFileRequest): Promise<{ fileId: string } | { refused: string }>;
}

export interface ProcessDeliveryAttachmentsDeps {
  readonly pool: SqlPool;
  readonly deliveries: WebhookDeliveryRepository;
  readonly raw: RawBodyReader;
  readonly files: RemoteFilesPort;
  readonly logger: Logger;
}

export type AttachmentsOutcome = "NO_DELIVERY" | "NO_ATTACHMENTS" | "ALREADY_DONE" | "DONE";

export interface AttachmentsResult {
  readonly outcome: AttachmentsOutcome;
  readonly registered: number;
  readonly rejected: number;
  readonly failed: number;
}

const NOTHING = { registered: 0, rejected: 0, failed: 0 } as const;

function count(notes: readonly AttachmentNote[]): Omit<AttachmentsResult, "outcome"> {
  return {
    registered: notes.filter((n) => n.status === "registered").length,
    rejected: notes.filter((n) => n.status === "attachment_rejected").length,
    failed: notes.filter((n) => n.status === "failed").length,
  };
}

export class ProcessDeliveryAttachmentsUseCase {
  constructor(private readonly deps: ProcessDeliveryAttachmentsDeps) {}

  /** `rawStorageKey` is the pointer the delivery's `external.*` event carries to its stored body. */
  async process(input: { tenantId: string; rawStorageKey: string }): Promise<AttachmentsResult> {
    const { pool, deliveries } = this.deps;
    const delivery = await withTenantTransaction(pool, input.tenantId, (tx) =>
      deliveries.findForAttachments(tx, input.rawStorageKey),
    );
    // An external event that no webhook delivery produced (a connector's, Phase 12) has no attachments here.
    if (delivery === undefined) return { outcome: "NO_DELIVERY", ...NOTHING };

    const attachments = await this.attachmentsOf(delivery);
    if (attachments.length === 0) return { outcome: "NO_ATTACHMENTS", ...NOTHING };

    const notes = new Map<number, AttachmentNote>(delivery.attachmentNotes.map((n) => [n.index, n]));
    const open = planAttachments(attachments, delivery.allowedAttachmentHosts).filter((p) => !notes.has(p.index));
    if (open.length === 0) return { outcome: "ALREADY_DONE", ...count([...notes.values()]) };

    let interrupted: unknown;
    for (const plan of open) {
      try {
        notes.set(plan.index, await this.note(input.tenantId, delivery, plan, attachments));
      } catch (error: unknown) {
        // Files could not answer now. What was settled so far is kept; the caller's retry does the rest.
        interrupted = error;
        break;
      }
    }
    const ordered = [...notes.values()].sort((a, b) => a.index - b.index);
    await withTenantTransaction(pool, input.tenantId, (tx) => deliveries.setAttachmentNotes(tx, delivery.id, ordered));
    const counts = count(ordered);
    this.deps.logger.info(
      { tenantId: input.tenantId, deliveryId: delivery.id, attachments: attachments.length, ...counts },
      "webhook.attachments.processed",
    );
    if (interrupted !== undefined) throw interrupted;
    return { outcome: "DONE", ...counts };
  }

  private async note(
    tenantId: string,
    delivery: DeliveryForAttachments,
    plan: AttachmentPlan,
    attachments: readonly AttachmentDescriptor[],
  ): Promise<AttachmentNote> {
    const filename = attachments[plan.index]?.filename ?? "";
    if (!plan.fetch) {
      return { index: plan.index, host: plan.host, filename, status: "attachment_rejected", reason: plan.reason };
    }
    // A declared type no file may have is settled here: Files would refuse it, after fetching nothing.
    const contentType = declaredContentType(plan.descriptor.contentType);
    if (contentType === undefined) {
      return { index: plan.index, host: plan.host, filename, status: "failed", reason: "FILE_TYPE_NOT_ALLOWED" };
    }
    const answer = await this.deps.files.register({
      tenantId,
      url: plan.descriptor.url,
      allowedHosts: delivery.allowedAttachmentHosts,
      filename: plan.descriptor.filename,
      contentType,
      idempotencyKey: attachmentIdempotencyKey(delivery.id, plan.index),
    });
    return "fileId" in answer
      ? { index: plan.index, host: plan.host, filename, status: "registered", fileId: answer.fileId }
      : { index: plan.index, host: plan.host, filename, status: "failed", reason: answer.refused };
  }

  /** The attachments as the sender signed them: read from the stored body, whose hash the delivery row holds. */
  private async attachmentsOf(delivery: DeliveryForAttachments): Promise<readonly AttachmentDescriptor[]> {
    let body: Buffer;
    try {
      body = await this.deps.raw.read(delivery.rawStorageKey);
    } catch (error: unknown) {
      throw new TransientError("DEPENDENCY_UNAVAILABLE", "the stored webhook body could not be read", { cause: error });
    }
    if (createHash("sha256").update(body).digest("hex") !== delivery.rawSha256) {
      throw new PermanentError("INTERNAL_ERROR", "the stored webhook body does not match the delivery's hash");
    }
    let payload: unknown;
    try {
      payload = JSON.parse(body.toString("utf8"));
    } catch {
      throw new PermanentError("INTERNAL_ERROR", "the stored webhook body is not JSON");
    }
    const parsed = marketEventV1.safeParse(payload);
    if (!parsed.success) throw new PermanentError("INTERNAL_ERROR", "the stored webhook body is not a market event");
    return parsed.data.attachments ?? [];
  }
}
