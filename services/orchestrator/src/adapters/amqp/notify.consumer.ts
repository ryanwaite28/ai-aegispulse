// orchestrator.notify.q consumer adapter (FR-NOTIF-01): the kit validates the envelope, then this runs the one
// dispatch; the kit acks, retries (1 s/5 s/30 s) or dead-letters. No logic here.
import type { AegisAmqpClient } from "@aegispulse/ts-platform/amqp";
import { consumeEnvelopes } from "@aegispulse/ts-platform/amqp";
import type { Logger } from "@aegispulse/ts-platform/logging";
import type { NotificationDispatch } from "../../service/notification-dispatch.js";

export function consumeNotifications(
  client: AegisAmqpClient,
  logger: Logger,
  dispatch: NotificationDispatch,
): ReturnType<typeof consumeEnvelopes> {
  return consumeEnvelopes({
    client,
    queue: "orchestrator.notify.q",
    logger,
    handler: async (envelope) => {
      await dispatch.run(envelope);
      return "processed";
    },
  });
}
