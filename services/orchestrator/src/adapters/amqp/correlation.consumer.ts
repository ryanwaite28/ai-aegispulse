// orchestrator.correlation.q consumer adapter (FR-COR-02): the kit validates the envelope, then this runs the one
// saga; the kit acks, retries (1 s/5 s/30 s) or dead-letters. No logic here.
import type { AegisAmqpClient } from "@aegispulse/ts-platform/amqp";
import { consumeEnvelopes } from "@aegispulse/ts-platform/amqp";
import type { Logger } from "@aegispulse/ts-platform/logging";
import type { ClassifiedSignalSaga } from "../../service/orchestrators/classified-signal.saga.js";

export function consumeClassifiedSignals(
  client: AegisAmqpClient,
  logger: Logger,
  saga: ClassifiedSignalSaga,
): ReturnType<typeof consumeEnvelopes> {
  return consumeEnvelopes({
    client,
    queue: "orchestrator.correlation.q",
    logger,
    handler: async (envelope) => {
      await saga.run(envelope);
      return "processed";
    },
  });
}
