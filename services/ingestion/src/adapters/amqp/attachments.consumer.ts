// ingestion.attachments.q consumer adapter (FR-WHK-06, ADR-0027): the kit validates the envelope, this hands the
// delivery's pointer to the one use case, and the kit acks, retries (5 s/30 s/30 s) or dead-letters. No logic here.
import type { AegisAmqpClient } from "@aegispulse/ts-platform/amqp";
import { consumeEnvelopes } from "@aegispulse/ts-platform/amqp";
import { PoisonMessageError } from "@aegispulse/ts-platform/errors";
import type { Logger } from "@aegispulse/ts-platform/logging";
import type { ProcessDeliveryAttachmentsUseCase } from "../../service/orchestrators/process-delivery-attachments.usecase.js";

export function consumeDeliveryAttachments(
  client: AegisAmqpClient,
  logger: Logger,
  attachments: ProcessDeliveryAttachmentsUseCase,
): ReturnType<typeof consumeEnvelopes> {
  return consumeEnvelopes({
    client,
    queue: "ingestion.attachments.q",
    logger,
    handler: async (envelope) => {
      const payload = envelope.payload as { rawStorageKey?: unknown };
      if (!envelope.eventType.startsWith("external.") || envelope.tenantId === null) {
        throw new PoisonMessageError("VALIDATION_ERROR", "not an external event with a tenant");
      }
      // An external event without a stored webhook body (a connector's, Phase 12) has no attachments to handle here.
      if (typeof payload.rawStorageKey !== "string") return "processed";
      await attachments.process({ tenantId: envelope.tenantId, rawStorageKey: payload.rawStorageKey });
      return "processed";
    },
  });
}
