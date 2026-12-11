// ReplayPublishPort over the contract topology (FR-RPL-02): a replayed copy goes out on aegispulse.retry to the
// shortest delay queue that dead-letters back into the target queue, like a dead-letter replay, so events needs only
// its aegispulse.retry grant (ADR-0018: svc_events is the replayer). Headers: the job, its generation, the original
// producer, and x-aegis-replay-of naming the job, without which consumers do not believe x-aegis-producer.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  HEADERS,
  PRODUCER_HEADER,
  publishRaw,
  REPLAY_OF_HEADER,
  replayRoute,
  type AegisAmqpClient,
} from "@aegispulse/ts-platform/amqp";
import type { ReplayPublishPort } from "../service/replay-runner.js";

export class TopologyReplayRunnerPublisher implements ReplayPublishPort {
  constructor(private readonly client: AegisAmqpClient) {}

  isReplayable(queue: string): boolean {
    return replayRoute(queue) !== undefined;
  }

  async publish(queue: string, m: Parameters<ReplayPublishPort["publish"]>[1]): Promise<void> {
    const route = replayRoute(queue);
    if (route === undefined) throw new Error(`no replay route into ${queue}`);
    await publishRaw(this.client, {
      exchange: route.exchange,
      routingKey: route.routingKey,
      body: Buffer.from(JSON.stringify(m.envelope)),
      headers: {
        [HEADERS.replayJob]: m.jobId,
        [HEADERS.replayGeneration]: m.generation,
        [PRODUCER_HEADER]: m.producer,
        [REPLAY_OF_HEADER]: `replay-job:${m.jobId}`,
      },
      messageId: m.envelope.eventId,
      correlationId: m.envelope.correlationId,
      type: m.envelope.eventType,
    });
  }
}

/** The contract topology's bindings (where ORIGINAL_ROUTE copies go), loaded once. */
export function topologyBindings(): { exchange: string; queue: string; routingKey: string }[] {
  const path = fileURLToPath(import.meta.resolve("@aegispulse/contracts/topology"));
  const topology = JSON.parse(readFileSync(path, "utf8")) as {
    bindings: { exchange: string; queue: string; routingKey: string }[];
  };
  return topology.bindings;
}
