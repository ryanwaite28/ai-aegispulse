// orchestrator.review.q consumer adapter (FR-DOC-04): the kit validates the envelope, then this runs the one saga; the
// kit acks, retries (1 s/5 s/30 s) or dead-letters. No logic here.
import type { AegisAmqpClient } from "@aegispulse/ts-platform/amqp";
import { consumeEnvelopes } from "@aegispulse/ts-platform/amqp";
import type { Logger } from "@aegispulse/ts-platform/logging";
import type { ExtractionReviewSaga } from "../../service/orchestrators/extraction-review.saga.js";

export function consumeExtractionReviews(
  client: AegisAmqpClient,
  logger: Logger,
  saga: ExtractionReviewSaga,
): ReturnType<typeof consumeEnvelopes> {
  return consumeEnvelopes({
    client,
    queue: "orchestrator.review.q",
    logger,
    handler: async (envelope) => {
      await saga.run(envelope);
      return "processed";
    },
  });
}
