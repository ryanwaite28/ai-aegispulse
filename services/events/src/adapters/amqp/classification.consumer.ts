// events.classification.q consumer adapter (FR-CLS-03): parse the classification.scan.requested envelope → one
// service action → the kit acks, retries (1 s/5 s/30 s) or dead-letters. No logic here.
import type { AegisAmqpClient } from "@aegispulse/ts-platform/amqp";
import { consumeEnvelopes, queuePolicy } from "@aegispulse/ts-platform/amqp";
import { PoisonMessageError } from "@aegispulse/ts-platform/errors";
import type { Logger } from "@aegispulse/ts-platform/logging";
import type { AiScanService } from "../../service/ai-scan.service.js";

const QUEUE = "events.classification.q";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function consumeScanRequests(
  client: AegisAmqpClient,
  logger: Logger,
  service: AiScanService,
): ReturnType<typeof consumeEnvelopes> {
  const tiers = queuePolicy(QUEUE).retryTiers.length;
  return consumeEnvelopes({
    client,
    queue: QUEUE,
    logger,
    handler: async (envelope, context) => {
      const payload = envelope.payload as { eventId?: unknown; revision?: unknown };
      if (
        envelope.eventType !== "classification.scan.requested" ||
        envelope.tenantId === null ||
        typeof payload.eventId !== "string" ||
        !UUID.test(payload.eventId) ||
        typeof payload.revision !== "number" ||
        !Number.isInteger(payload.revision)
      ) {
        throw new PoisonMessageError("VALIDATION_ERROR", "not a classification.scan.requested envelope");
      }
      const outcome = await service.runAiScan(
        { tenantId: envelope.tenantId, eventId: payload.eventId, revision: payload.revision },
        { retriesLeft: Math.max(0, tiers - context.retryCount) },
      );
      return outcome === "skipped" ? "duplicate" : "processed";
    },
  });
}
