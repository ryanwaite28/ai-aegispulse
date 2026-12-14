// The gateway's per-pod event feed (FR-SSE-01): its own exclusive queue `gateway.sse.{podId}` from the topology contract,
// declared by the kit's feed client (also after a reconnect) and fanned out to the open streams by the StreamHub.
import { hostname } from "node:os";
import {
  consumeFeed,
  createFeedClient,
  dynamicQueue,
  parseEnvelope,
  queueId,
  type AegisFeedClient,
} from "@aegispulse/ts-platform/amqp";
import type { Logger } from "@aegispulse/ts-platform/logging";
import type { StreamHub } from "./streams.js";

export const SSE_QUEUE_PATTERN = "gateway.sse.{podId}";

export interface GatewayFeed {
  readonly client: AegisFeedClient;
  ready(): boolean;
}

/** Creates the feed client and its consumer; the caller runs `client.init()` (connectWithRetry) and closes it. */
export function createGatewayFeed(
  url: string,
  logger: Logger,
  hub: StreamHub,
  podId: string = queueId(hostname()),
): GatewayFeed {
  const queue = dynamicQueue(SSE_QUEUE_PATTERN, podId);
  const client = createFeedClient({ url, service: "aegispulse-gateway", logger, queue });
  consumeFeed({ client, queue, logger, parse: parseEnvelope, onEnvelope: (envelope) => hub.publish(envelope) });
  return { client, ready: () => client.state === "ready" };
}
