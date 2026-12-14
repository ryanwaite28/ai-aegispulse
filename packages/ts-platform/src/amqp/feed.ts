// Best-effort event feed on a per-process dynamic queue (FR-SSE-01; topology `dynamicQueues`). The one place a runtime
// declares broker objects: its own exclusive, auto-delete queue and the contract's bindings for it, never exchanges
// (those belong to the topology Job). The broker limits the bindings to the contract keys (ADR-0018 re-review L-3).
// Messages are acked on receipt: the feed may drop (x-overflow drop-head) and never retries or dead-letters.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { RabbitMQClient } from "rxjs-rabbitmq";
import type { Subscription } from "rxjs";
import type { CanonicalEnvelope } from "@aegispulse/contracts/generated/ts/envelope.ts";
import type { ExchangeName } from "@aegispulse/contracts/generated/ts/topology.ts";
import { describeError } from "../errors/index.js";
import type { Logger } from "../logging/index.js";
import { getMeter } from "../telemetry/index.js";
import {
  connectionUser,
  contractProducerPolicy,
  effectiveProducer,
  PRODUCER_HEADER,
  producerAllowed,
  REPLAY_OF_HEADER,
  routingMatches,
} from "./producers.js";

export type AegisFeedClient = RabbitMQClient<string, ExchangeName, string>;

export interface DynamicQueue {
  readonly name: string;
  readonly bindings: readonly { readonly exchange: ExchangeName; readonly routingKey: string }[];
  readonly arguments: Readonly<Record<string, unknown>>;
}

interface TopologyDynamicQueue {
  pattern: string;
  owner: string;
  exclusive?: boolean;
  autoDelete?: boolean;
  arguments?: Record<string, unknown>;
  bindings: { exchange: ExchangeName; routingKey: string }[];
}

/** The contract's dynamic queue `pattern` (e.g. `gateway.sse.{podId}`) instantiated for `id`. */
export function dynamicQueue(pattern: string, id: string): DynamicQueue {
  const path = fileURLToPath(import.meta.resolve("@aegispulse/contracts/topology"));
  const topology = JSON.parse(readFileSync(path, "utf8")) as { dynamicQueues?: TopologyDynamicQueue[] };
  const found = topology.dynamicQueues?.find((d) => d.pattern === pattern);
  if (found === undefined) throw new TypeError(`no dynamic queue ${pattern} in the topology contract`);
  if (!/^[a-z0-9-]{1,100}$/.test(id)) throw new TypeError(`dynamic queue id must be [a-z0-9-]{1,100}: ${id}`);
  return {
    name: found.pattern.replace(/\{[^}]+\}$/, id),
    bindings: found.bindings.map((b) => ({ exchange: b.exchange, routingKey: b.routingKey })),
    arguments: { ...found.arguments },
  };
}

/** A host name as a dynamic queue id: lowercase, anything outside [a-z0-9-] → "-", at most 100 characters. */
export function queueId(host: string): string {
  const id = host
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, "-")
    .slice(0, 100);
  return id === "" ? "pod" : id;
}

export interface FeedClientOptions {
  readonly url: string;
  /** Shown as the broker connection name. */
  readonly service: string;
  readonly logger: Logger;
  readonly queue: DynamicQueue;
  readonly prefetch?: number;
}

const IDENTITY = new WeakMap<AegisFeedClient, string>();

/** Creates (does not connect) the feed client; `client.init()` declares the queue and bindings, also on reconnect. */
export function createFeedClient(options: FeedClientOptions): AegisFeedClient {
  const log = options.logger.child({ component: "amqp-feed", queue: options.queue.name });
  const client = new RabbitMQClient<string, ExchangeName, string>({
    connection_url: options.url,
    socketOptions: { clientProperties: { connection_name: `${options.service}-feed` } },
    stopAutoInit: true,
    topology: "declare",
    confirm: false,
    unhandledMessages: "ack",
    prefetch: options.prefetch ?? 100,
    retryAttempts: 0,
    retryDelay: 1_000,
    maxRetryDelay: 30_000,
    readyTimeoutMs: 10_000,
    drainTimeoutMs: 5_000,
    queues: [
      {
        name: options.queue.name,
        options: { durable: false, exclusive: true, autoDelete: true, arguments: { ...options.queue.arguments } },
      },
    ],
    exchanges: [], // never declared here: the topology Job owns them, and svc_gateway may not configure them
    bindings: options.queue.bindings.map((b) => ({
      queue: options.queue.name,
      exchange: b.exchange,
      routingKey: b.routingKey,
    })),
    serializers: {
      "application/json": {
        serialize: (value: unknown) => Buffer.from(JSON.stringify(value), "utf8"),
        deserialize: (value: Buffer) => value,
      },
    },
    logger: {
      debug: (...args: unknown[]) => log.debug(String(args[0])),
      info: (...args: unknown[]) => log.info(String(args[0])),
      warn: (...args: unknown[]) => log.warn({ detail: args.slice(1).map((a) => describeError(a)) }, String(args[0])),
      error: (...args: unknown[]) => log.error({ detail: args.slice(1).map((a) => describeError(a)) }, String(args[0])),
    },
  });
  IDENTITY.set(client, connectionUser(options.url));
  return client;
}

export type FeedDropReason = "invalid_envelope" | "producer_not_allowed";

export interface ConsumeFeedOptions {
  readonly client: AegisFeedClient;
  readonly queue: DynamicQueue;
  readonly logger: Logger;
  /** Called synchronously per valid envelope from an allowed producer; must not throw (a throw is logged). */
  readonly onEnvelope: (envelope: CanonicalEnvelope) => void;
  readonly parse: (content: Buffer) => CanonicalEnvelope;
}

let dropped: ReturnType<ReturnType<typeof getMeter>["createCounter"]> | undefined;
function droppedCounter(): NonNullable<typeof dropped> {
  dropped ??= getMeter().createCounter("aegispulse_feed_dropped_total", {
    description: "Feed messages dropped before fan-out, by reason",
  });
  return dropped;
}

function header(headers: Record<string, unknown>, name: string): string | undefined {
  const raw = headers[name];
  if (typeof raw === "string") return raw;
  if (Buffer.isBuffer(raw)) return raw.toString("utf8");
  return undefined;
}

/**
 * Acks every delivery on receipt, then validates the envelope and the producer (ADR-0018, as `consumeEnvelopes`) and
 * hands it on. Nothing is retried, requeued or dead-lettered: the feed is best-effort (FR-SSE-02).
 */
export function consumeFeed(options: ConsumeFeedOptions): Subscription {
  const { client, queue, logger, onEnvelope, parse } = options;
  const self = IDENTITY.get(client);
  if (self === undefined) throw new Error("feed client was not created by createFeedClient");
  const producers = contractProducerPolicy();
  const log = logger.child({ queue: queue.name });
  const drop = (reason: FeedDropReason, fields: Record<string, unknown>): void => {
    droppedCounter().add(1, { reason });
    log.debug({ ...fields, reason }, "feed message dropped");
  };
  return client.onQueue(queue.name).handleAll((delivery) => {
    delivery.ack();
    const { properties, fields, content } = delivery.message;
    const headers = (properties.headers ?? {}) as Record<string, unknown>;
    let envelope: CanonicalEnvelope;
    try {
      envelope = parse(content);
    } catch (error: unknown) {
      drop("invalid_envelope", { err: describeError(error) });
      return;
    }
    const userId = properties.userId as unknown;
    const producer = effectiveProducer(
      producers,
      self,
      typeof userId === "string" ? userId : undefined,
      header(headers, PRODUCER_HEADER),
      header(headers, REPLAY_OF_HEADER),
    );
    if (
      !routingMatches(fields.exchange, fields.routingKey, envelope.eventType) ||
      !producerAllowed(producers, producer, envelope.eventType)
    ) {
      drop("producer_not_allowed", { eventId: envelope.eventId, eventType: envelope.eventType });
      return;
    }
    try {
      onEnvelope(envelope);
    } catch (error: unknown) {
      log.error({ err: describeError(error), eventId: envelope.eventId }, "feed handler failed; event skipped");
    }
  });
}
