// AMQP consumer/publisher kit (PROJECT.md §6.4, §6.5, FR-MSG-01, NFR-02/07/10) on rxjs-rabbitmq 3.x
// (docs/evidence/rxjs-rabbitmq-3.0.0-review.md).
// - Runtime users never declare topology: the client runs in topology 'verify' (passive checks only).
// - Publishes are confirmed (confirm channel) and mandatory; envelopes carry the §6.4 AMQP properties/headers.
// - Consumers: parse + validate envelope → log/trace context → ONE handler (a service action) → ack;
//   failures are classified: TRANSIENT → republish to aegispulse.retry / {queue}.retry.{tier} with x-retry-count+1;
//   PERMANENT/POISON or retries exhausted → republish to aegispulse.dlx / {queue} with error headers.
//   Republish is confirm-then-ack (the library nack-requeues the original if the copy isn't confirmed).
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Ajv2020, type ValidateFunction } from "ajv/dist/2020.js";
import addFormatsImport from "ajv-formats";
import { RabbitMQClient, type RmqEventMessage } from "rxjs-rabbitmq";
import type { Subscription } from "rxjs";
import type { CanonicalEnvelope } from "@aegispulse/contracts/generated/ts/envelope.ts";
import type { ExchangeName, QueueName, WorkQueueName } from "@aegispulse/contracts/generated/ts/topology.ts";
import {
  classifyFailure,
  deadLetterMessage,
  describeError,
  PoisonMessageError,
  stackHash,
  type ClassifiedFailure,
} from "../errors/index.js";
import { runWithContext, type Logger } from "../logging/index.js";
import { extractTraceContext, getMeter, injectTraceHeaders, SpanKind, withSpan } from "../telemetry/index.js";
import type { EnvelopePublisher, OutboxMessage } from "../outbox/index.js";
import {
  connectionUser,
  contractProducerPolicy,
  effectiveProducer,
  PRODUCER_HEADER,
  producerAllowed,
  REPLAY_OF_HEADER,
  routingMatches,
} from "./producers.js";

export * from "./producers.js";
export * from "./feed.js";

export type AegisAmqpClient = RabbitMQClient<QueueName, ExchangeName, string>;
export type AegisDelivery = RmqEventMessage<unknown, QueueName, ExchangeName, string>;

export const RETRY_EXCHANGE: ExchangeName = "aegispulse.retry";

/** Each client's broker user: stamped as AMQP user_id on everything it publishes (ADR-0018). */
const IDENTITY = new WeakMap<AegisAmqpClient, string>();

function identityOf(client: AegisAmqpClient): string {
  const user = IDENTITY.get(client);
  if (user === undefined) throw new Error("AMQP client was not created by createAmqpClient");
  return user;
}

/** `{ userId }` for publish options; omitted for a URL without a user (the broker would reject an empty one). */
function stamp(client: AegisAmqpClient): { userId?: string } {
  const user = identityOf(client);
  return user === "" ? {} : { userId: user };
}
export const DEAD_LETTER_EXCHANGE: ExchangeName = "aegispulse.dlx";

export const HEADERS = {
  retryCount: "x-retry-count",
  tenant: "x-aegis-tenant",
  schemaVersion: "x-aegis-schema-version",
  replayJob: "x-aegis-replay-job",
  replayGeneration: "x-aegis-replay-generation",
  errorCode: "x-aegis-error-code",
  originalQueue: "x-aegis-original-queue",
  errorMessage: "x-aegis-error-message",
  errorStackHash: "x-aegis-error-stack-hash",
} as const;

// ── Topology policy (read from the contract, never hard-coded) ────────────────

interface TopologyQueue {
  readonly name: string;
  readonly role?: string;
  readonly arguments?: Readonly<Record<string, unknown>>;
  readonly prefetch?: number;
  readonly retryTiers?: readonly string[];
  readonly deadLetterQueue?: string | null;
}

export interface QueuePolicy {
  readonly queue: WorkQueueName;
  readonly prefetch: number;
  /** Delay tier per retry attempt, e.g. ["1s","5s","30s"]; attempt n uses tiers[n]. */
  readonly retryTiers: readonly string[];
  /** False for queues without a DLQ (events.deadletter.q): failures are requeued for the broker's delivery limit. */
  readonly deadLetter: boolean;
}

let policies: ReadonlyMap<string, QueuePolicy> | undefined;

function loadPolicies(): ReadonlyMap<string, QueuePolicy> {
  if (policies !== undefined) return policies;
  const path = fileURLToPath(import.meta.resolve("@aegispulse/contracts/topology"));
  const topology = JSON.parse(readFileSync(path, "utf8")) as { queues: TopologyQueue[] };
  const map = new Map<string, QueuePolicy>();
  for (const q of topology.queues) {
    if (q.role !== undefined) continue;
    map.set(q.name, {
      queue: q.name as WorkQueueName,
      prefetch: q.prefetch ?? 10,
      retryTiers: q.retryTiers ?? [],
      deadLetter: typeof q.deadLetterQueue === "string" && q.deadLetterQueue.length > 0,
    });
  }
  policies = map;
  return map;
}

let delayRoutes: ReadonlyMap<string, { routingKey: string; delayMs: number }> | undefined;

/**
 * How to put a message back on `queue` through the contract topology (dead-letter replay, FR-MSG-03): the shortest
 * retry/delay queue whose TTL dead-letters into `queue`, published via aegispulse.retry (routing key = that queue).
 * Runtime users may write to aegispulse.retry (§5.7.3), so no default-exchange grant is needed. Undefined when the
 * queue has no such route.
 */
export function replayRoute(
  queue: string,
): { exchange: ExchangeName; routingKey: string; delayMs: number } | undefined {
  if (delayRoutes === undefined) {
    const path = fileURLToPath(import.meta.resolve("@aegispulse/contracts/topology"));
    const topology = JSON.parse(readFileSync(path, "utf8")) as { queues: TopologyQueue[] };
    const map = new Map<string, { routingKey: string; delayMs: number }>();
    for (const q of topology.queues) {
      if (q.role !== "retry" && q.role !== "delay") continue;
      const target = q.arguments?.["x-dead-letter-routing-key"];
      const ttl = q.arguments?.["x-message-ttl"];
      if (typeof target !== "string" || typeof ttl !== "number") continue;
      const best = map.get(target);
      if (best === undefined || ttl < best.delayMs) map.set(target, { routingKey: q.name, delayMs: ttl });
    }
    delayRoutes = map;
  }
  const route = delayRoutes.get(queue);
  return route === undefined ? undefined : { exchange: RETRY_EXCHANGE, ...route };
}

/** Every work queue in the topology contract (e.g. to pre-create per-queue metric series). */
export function workQueueNames(): WorkQueueName[] {
  return [...loadPolicies().values()].map((p) => p.queue);
}

export function queuePolicy(queue: WorkQueueName): QueuePolicy {
  const policy = loadPolicies().get(queue);
  if (policy === undefined) throw new TypeError(`queue ${queue} is not a work queue in the topology contract`);
  return policy;
}

// ── Envelope validation ───────────────────────────────────────────────────────

let validator: ValidateFunction | undefined;

function envelopeValidator(): ValidateFunction {
  if (validator !== undefined) return validator;
  const path = fileURLToPath(import.meta.resolve("@aegispulse/contracts/envelope"));
  const ajv = new Ajv2020({ strict: true, allErrors: true, allowUnionTypes: true });
  (addFormatsImport as unknown as (a: Ajv2020) => Ajv2020)(ajv);
  validator = ajv.compile(JSON.parse(readFileSync(path, "utf8")) as object);
  return validator;
}

/** Parses and validates a message body as a canonical envelope (schemaVersion 1.x). Throws PoisonMessageError. */
export function parseEnvelope(content: Buffer): CanonicalEnvelope {
  let value: unknown;
  try {
    value = JSON.parse(content.toString("utf8")) as unknown;
  } catch (error: unknown) {
    throw new PoisonMessageError("ENVELOPE_INVALID", "message body is not JSON", { cause: error });
  }
  const validate = envelopeValidator();
  if (!validate(value)) {
    const first = validate.errors?.[0];
    const where = first === undefined ? "" : ` at ${first.instancePath || "/"} (${first.keyword})`;
    throw new PoisonMessageError("ENVELOPE_INVALID", `envelope failed schema validation${where}`);
  }
  return value as CanonicalEnvelope;
}

// ── Client ────────────────────────────────────────────────────────────────────

export interface AmqpClientOptions {
  /** AMQP_URL (vhost per environment). */
  readonly url: string;
  /** Runtime name, shown as the broker connection name. */
  readonly service: string;
  readonly logger: Logger;
  /** Work queues this runtime consumes (verified at init; prefetch comes from the contract). */
  readonly consumes?: readonly WorkQueueName[];
  /** Exchanges this runtime publishes to (verified at init). */
  readonly publishesTo?: readonly ExchangeName[];
  /** AMQP_PREFETCH_DEFAULT, used when the runtime consumes nothing. */
  readonly defaultPrefetch?: number;
}

/**
 * Creates (does not connect) the runtime's client. Call `client.init()` inside connectWithRetry at startup.
 * One consume channel carries one basic.qos, so with several queues the smallest contract prefetch wins
 * (memory stays bounded for the most expensive queue).
 */
export function createAmqpClient(options: AmqpClientOptions): AegisAmqpClient {
  const consumes = options.consumes ?? [];
  const exchanges = new Set<ExchangeName>(options.publishesTo ?? []);
  if (consumes.length > 0) {
    exchanges.add(RETRY_EXCHANGE);
    exchanges.add(DEAD_LETTER_EXCHANGE);
  }
  const prefetch =
    consumes.length > 0 ? Math.min(...consumes.map((q) => queuePolicy(q).prefetch)) : (options.defaultPrefetch ?? 10);
  const log = options.logger.child({ component: "amqp" });
  const client = new RabbitMQClient<QueueName, ExchangeName, string>({
    connection_url: options.url,
    socketOptions: { clientProperties: { connection_name: options.service } },
    stopAutoInit: true,
    topology: "verify",
    confirm: true,
    unhandledMessages: "nack-requeue",
    prefetch,
    retryAttempts: 0, // recover forever after the first successful connect; startup is bounded by connectWithRetry
    retryDelay: 1_000,
    maxRetryDelay: 30_000,
    readyTimeoutMs: 10_000,
    drainTimeoutMs: 20_000,
    queues: consumes.map((name) => ({ name })),
    exchanges: [...exchanges].map((name) => ({ name, type: "topic" })), // retry is topic too (ADR-0018)
    // Bodies are parsed by the kit, so an undeserializable message becomes POISON → DLQ instead of a silent reject.
    serializers: {
      "application/json": {
        // Buffers pass through unchanged: dead-letter replay republishes the stored bytes (FR-MSG-03).
        serialize: (value: unknown) => (Buffer.isBuffer(value) ? value : Buffer.from(JSON.stringify(value), "utf8")),
        deserialize: (value: Buffer) => value,
      },
    },
    hooks: {
      onPublish: (properties) => injectTraceHeaders(properties.headers),
    },
    logger: {
      debug: (...args: unknown[]) => log.debug({ detail: args.slice(1).map((a) => describeError(a)) }, String(args[0])),
      info: (...args: unknown[]) => log.info(String(args[0])),
      warn: (...args: unknown[]) => log.warn({ detail: args.slice(1).map((a) => describeError(a)) }, String(args[0])),
      error: (...args: unknown[]) => log.error({ detail: args.slice(1).map((a) => describeError(a)) }, String(args[0])),
    },
  });
  IDENTITY.set(client, connectionUser(options.url));
  if (consumes.length > 0) observeBacklog(client, consumes);
  return client;
}

/**
 * NFR-07 `aegispulse_consumer_lag_messages{queue}`: messages waiting in each consumed queue (not yet delivered), read
 * with a passive queue check on every metric collection. Nothing is observed while the client is not ready.
 */
function observeBacklog(client: AegisAmqpClient, queues: readonly WorkQueueName[]): void {
  const gauge = getMeter().createObservableGauge("aegispulse_consumer_lag_messages", {
    description: "Messages ready in a consumed queue, waiting for this runtime",
  });
  gauge.addCallback(async (result) => {
    const channel = client.state === "ready" ? client.getChannel() : null;
    if (channel === null) return;
    for (const queue of queues) {
      const ok = await channel.checkQueue(queue).catch(() => undefined);
      if (ok !== undefined) result.observe(ok.messageCount, { queue });
    }
  });
}

/** Readiness check (NFR-11 d): connected, channels open, topology verified, consumers attached. */
export function amqpReadyCheck(client: AegisAmqpClient): () => Promise<void> {
  return async () => {
    if (client.state !== "ready") throw new Error(`amqp client is ${client.state}`);
  };
}

// ── Publisher ─────────────────────────────────────────────────────────────────

/** Confirmed envelope publisher (used by the outbox relay and by storeless producers). */
export class AmqpPublisher implements EnvelopePublisher {
  constructor(private readonly client: AegisAmqpClient) {}

  publishEnvelope(message: OutboxMessage, extraHeaders: Readonly<Record<string, string | number>> = {}): Promise<void> {
    const { envelope } = message;
    const headers: Record<string, unknown> = { [HEADERS.schemaVersion]: envelope.schemaVersion, ...extraHeaders };
    if (envelope.tenantId !== null) headers[HEADERS.tenant] = envelope.tenantId;
    return this.client.publishEvent({
      exchange: message.exchange,
      routingKey: message.routingKey,
      data: envelope,
      publishOptions: {
        messageId: envelope.eventId,
        correlationId: envelope.correlationId,
        type: envelope.eventType,
        ...stamp(this.client),
        contentType: "application/json",
        persistent: true,
        mandatory: true,
        timestamp: Math.floor(Date.now() / 1000),
        headers,
      },
    });
  }
}

/** A message published as-is (dead-letter replay, FR-MSG-03): stored bytes plus the AMQP properties to restore. */
export interface RawMessage {
  readonly exchange: ExchangeName;
  readonly routingKey: string;
  readonly body: Buffer;
  readonly headers: Readonly<Record<string, unknown>>;
  readonly messageId?: string | undefined;
  readonly correlationId?: string | undefined;
  readonly type?: string | undefined;
}

/** Confirmed publish of stored bytes (contentType application/json, persistent, mandatory). */
export function publishRaw(client: AegisAmqpClient, message: RawMessage): Promise<void> {
  return client.publishEvent({
    exchange: message.exchange,
    routingKey: message.routingKey,
    data: message.body,
    publishOptions: {
      ...(message.messageId === undefined ? {} : { messageId: message.messageId }),
      ...(message.correlationId === undefined ? {} : { correlationId: message.correlationId }),
      ...(message.type === undefined ? {} : { type: message.type }),
      ...stamp(client), // a replay is carried by this principal; x-aegis-producer in headers names the origin
      contentType: "application/json",
      persistent: true,
      mandatory: true,
      timestamp: Math.floor(Date.now() / 1000),
      headers: { ...message.headers },
    },
  });
}

// ── Consumer ──────────────────────────────────────────────────────────────────

export interface DeliveryContext {
  readonly queue: WorkQueueName;
  /** Exchange and routing key the message was published with (archived with the event, FR-EVT-03). */
  readonly exchange: string;
  readonly routingKey: string;
  /** Retries already spent (x-retry-count). */
  readonly retryCount: number;
  /** 0 for original deliveries; replays carry x-aegis-replay-generation (dedup key, NFR-02). */
  readonly replayGeneration: number;
  readonly replayJob: string | undefined;
  readonly redelivered: boolean;
}

/** "duplicate" when the service's dedup check found the message already processed (acked either way). */
export type HandlerOutcome = "processed" | "duplicate";

export type EnvelopeHandler = (
  envelope: CanonicalEnvelope,
  context: DeliveryContext,
  // `void` lets plain `async () => { … }` handlers type-check; only an explicit "duplicate" changes the outcome.
  // eslint-disable-next-line @typescript-eslint/no-invalid-void-type
) => Promise<HandlerOutcome | void>;

export type ConsumerOutcome = "success" | "duplicate" | "retry" | "dead_letter" | "requeue";

export interface ConsumeOptions {
  readonly client: AegisAmqpClient;
  readonly queue: WorkQueueName;
  readonly logger: Logger;
  /** Calls exactly one service action. */
  readonly handler: EnvelopeHandler;
}

function headerInt(headers: Record<string, unknown>, name: string): number {
  const raw = headers[name];
  const n = typeof raw === "number" ? raw : typeof raw === "string" ? Number(raw) : Number.NaN;
  return Number.isInteger(n) && n >= 0 ? n : 0;
}

function headerString(headers: Record<string, unknown>, name: string): string | undefined {
  const raw = headers[name];
  if (typeof raw === "string") return raw;
  if (Buffer.isBuffer(raw)) return raw.toString("utf8");
  return undefined;
}

const processedCounter = (() => {
  let counter: ReturnType<ReturnType<typeof getMeter>["createCounter"]> | undefined;
  return () =>
    (counter ??= getMeter().createCounter("aegispulse_consumer_processed_total", {
      description: "Consumer deliveries by queue and outcome",
    }));
})();

/** Decides what happens to a failed delivery (pure; exported for tests). */
export function failureRoute(
  policy: QueuePolicy,
  retryCount: number,
  failure: ClassifiedFailure,
): { action: "retry"; routingKey: string } | { action: "dead_letter" } | { action: "requeue" } {
  if (failure.kind === "TRANSIENT" && retryCount < policy.retryTiers.length) {
    return { action: "retry", routingKey: `${policy.queue}.retry.${policy.retryTiers[retryCount] ?? ""}` };
  }
  return policy.deadLetter ? { action: "dead_letter" } : { action: "requeue" };
}

/**
 * Subscribes the handler to `queue` (consumption starts lazily on subscribe). Unsubscribe or client.close()
 * stops it; close() drains in-flight handlers first (NFR-11).
 */
export function consumeEnvelopes(options: ConsumeOptions): Subscription {
  const { client, queue, logger, handler } = options;
  const policy = queuePolicy(queue);
  const log = logger.child({ queue });
  const self = identityOf(client);
  const producers = contractProducerPolicy();

  /**
   * Republishes carry this runtime's user_id and overwrite x-aegis-producer with the producer verified here, so a
   * forged header never survives into a retry or a dead letter (ADR-0018).
   */
  const settleFailure = async (
    delivery: AegisDelivery,
    retryCount: number,
    error: unknown,
    producer: string,
  ): Promise<ConsumerOutcome> => {
    const failure = classifyFailure(error);
    const route = failureRoute(policy, retryCount, failure);
    const fields = { code: failure.code, kind: failure.kind, retryCount, err: describeError(error) };
    try {
      if (route.action === "retry") {
        await delivery.republish({
          exchange: RETRY_EXCHANGE,
          routingKey: route.routingKey,
          headers: { [HEADERS.retryCount]: retryCount + 1, [PRODUCER_HEADER]: producer },
          properties: stamp(client),
        });
        log.warn({ ...fields, tier: route.routingKey }, "handler failed; scheduled retry");
        return "retry";
      }
      if (route.action === "dead_letter") {
        await delivery.republish({
          exchange: DEAD_LETTER_EXCHANGE,
          routingKey: queue,
          headers: {
            [HEADERS.errorCode]: failure.code,
            [HEADERS.originalQueue]: queue,
            [HEADERS.errorMessage]: deadLetterMessage(error),
            [HEADERS.errorStackHash]: stackHash(error),
            [PRODUCER_HEADER]: producer,
          },
          properties: stamp(client),
        });
        log.error(fields, "message dead-lettered");
        return "dead_letter";
      }
      delivery.nack(true);
      log.error(fields, "handler failed on a queue without DLQ; requeued (broker delivery limit applies)");
      return "requeue";
    } catch (republishError: unknown) {
      // The library already nack-requeued the original; the broker redelivers it.
      log.error(
        { ...fields, republishErr: describeError(republishError) },
        "retry/DLQ republish failed; original requeued",
      );
      return "requeue";
    }
  };

  const onDelivery = async (delivery: AegisDelivery): Promise<void> => {
    const headers = (delivery.message.properties.headers ?? {}) as Record<string, unknown>;
    const retryCount = headerInt(headers, HEADERS.retryCount);
    const userId = delivery.message.properties.userId as unknown;
    const producer = effectiveProducer(
      producers,
      self,
      typeof userId === "string" ? userId : undefined,
      headerString(headers, PRODUCER_HEADER),
      headerString(headers, REPLAY_OF_HEADER),
    );
    let outcome: ConsumerOutcome;
    let envelope: CanonicalEnvelope;
    try {
      envelope = parseEnvelope(delivery.message.content);
    } catch (error: unknown) {
      outcome = await settleFailure(delivery, retryCount, error, producer);
      processedCounter().add(1, { queue, outcome });
      return;
    }
    const routed = routingMatches(
      delivery.message.fields.exchange,
      delivery.message.fields.routingKey,
      envelope.eventType,
    );
    if (!routed || !producerAllowed(producers, producer, envelope.eventType)) {
      // Not attributable to a principal the contract allows for this event type: never reaches the handler.
      log.warn(
        { eventId: envelope.eventId, eventType: envelope.eventType, producer: producer === "" ? "(none)" : producer },
        "producer not allowed for event type",
      );
      outcome = await settleFailure(
        delivery,
        retryCount,
        new PoisonMessageError(
          "PRODUCER_NOT_ALLOWED",
          routed
            ? `producer ${producer === "" ? "(none)" : producer} may not publish ${envelope.eventType}`
            : `routing key ${delivery.message.fields.routingKey} does not match eventType ${envelope.eventType}`,
        ),
        producer,
      );
      processedCounter().add(1, { queue, outcome });
      return;
    }
    const context: DeliveryContext = {
      queue,
      exchange: delivery.message.fields.exchange,
      routingKey: delivery.message.fields.routingKey,
      retryCount,
      replayGeneration: headerInt(headers, HEADERS.replayGeneration),
      replayJob: headerString(headers, HEADERS.replayJob),
      redelivered: delivery.message.fields.redelivered,
    };
    const logContext = {
      correlationId: envelope.correlationId,
      eventId: envelope.eventId,
      ...(envelope.tenantId === null ? {} : { tenantId: envelope.tenantId }),
    };
    outcome = await runWithContext(logContext, () =>
      withSpan(
        `${queue} process`,
        {
          kind: SpanKind.CONSUMER,
          parent: extractTraceContext(headers),
          attributes: {
            "messaging.system": "rabbitmq",
            "messaging.destination.name": queue,
            "messaging.message.id": envelope.eventId,
            "messaging.operation.type": "process",
            "aegis.event_type": envelope.eventType,
            "aegis.retry_count": retryCount,
          },
        },
        async (): Promise<ConsumerOutcome> => {
          try {
            const result = await handler(envelope, context);
            delivery.ack();
            return result === "duplicate" ? "duplicate" : "success";
          } catch (error: unknown) {
            return settleFailure(delivery, retryCount, error, producer);
          }
        },
      ),
    );
    processedCounter().add(1, { queue, outcome });
  };

  return client.onQueue(queue).handleAll((delivery) => onDelivery(delivery));
}

// ── Raw consumer (dead-letter registry) ───────────────────────────────────────

/** A delivery as received: bytes, headers and the properties needed to record or replay it. */
export interface RawDelivery {
  readonly content: Buffer;
  readonly headers: Readonly<Record<string, unknown>>;
  readonly messageId: string | undefined;
  readonly correlationId: string | undefined;
  readonly type: string | undefined;
  readonly exchange: string;
  readonly routingKey: string;
  readonly redelivered: boolean;
}

export interface ConsumeRawOptions {
  readonly client: AegisAmqpClient;
  /** A queue without a DLQ (events.deadletter.q): failures are never dead-lettered again. */
  readonly queue: WorkQueueName;
  readonly logger: Logger;
  /** Calls exactly one service action. */
  readonly handler: (delivery: RawDelivery) => Promise<void>;
  /** First in-process retry delay (§5.5: 5 s); doubles per attempt up to `maxDelayMs`. */
  readonly initialDelayMs?: number;
  readonly maxDelayMs?: number;
  /** How long one delivery is held and retried before it is requeued (below the broker's 30 min ack timeout). */
  readonly maxHoldMs?: number;
}

/**
 * Consumes a queue whose bodies may be anything (poison included), without envelope validation. Success acks.
 * Failure retries in-process with capped backoff (5 s → 60 s) while holding the delivery, so a store outage of up to
 * `maxHoldMs` costs no redelivery; only then (or on shutdown) the delivery is nack-requeued. Each requeue counts
 * against the quorum queue's x-delivery-limit (10), so a message survives ~10 × maxHoldMs of outage instead of
 * ~10 × 5 s. Nothing is dead-lettered twice (§5.5 dead-letter routing note). Holding deliveries applies
 * backpressure: while the store is down, nothing else on this queue can succeed either.
 */
export function consumeRaw(options: ConsumeRawOptions): Subscription {
  const { client, queue, logger, handler } = options;
  if (queuePolicy(queue).deadLetter) throw new TypeError(`${queue} has a DLQ; use consumeEnvelopes`);
  const initialDelayMs = options.initialDelayMs ?? 5_000;
  const maxDelayMs = options.maxDelayMs ?? 60_000;
  const maxHoldMs = options.maxHoldMs ?? 20 * 60_000;
  const log = logger.child({ queue });
  const stopping = (): boolean => client.state === "closing" || client.state === "closed";
  /** Sleeps up to `ms`, waking early when the client starts closing. */
  const pause = async (ms: number): Promise<void> => {
    const until = Date.now() + ms;
    while (Date.now() < until && !stopping()) {
      await new Promise((resolve) => setTimeout(resolve, Math.min(250, until - Date.now())));
    }
  };
  return client.onQueue(queue).handleAll(async (delivery) => {
    const { properties, fields, content } = delivery.message;
    const raw: RawDelivery = {
      content,
      headers: (properties.headers ?? {}) as Record<string, unknown>,
      messageId: typeof properties.messageId === "string" ? properties.messageId : undefined,
      correlationId: typeof properties.correlationId === "string" ? properties.correlationId : undefined,
      type: typeof properties.type === "string" ? properties.type : undefined,
      exchange: fields.exchange,
      routingKey: fields.routingKey,
      redelivered: fields.redelivered,
    };
    const started = Date.now();
    let delayMs = initialDelayMs;
    let outcome: ConsumerOutcome = "requeue";
    for (let attempt = 1; ; attempt++) {
      try {
        await handler(raw);
        delivery.ack();
        outcome = "success";
        break;
      } catch (error: unknown) {
        const giveBack = stopping() || Date.now() - started + delayMs > maxHoldMs;
        log.error(
          { err: describeError(error), attempt, ...(giveBack ? {} : { retryInMs: delayMs }) },
          giveBack ? "raw handler failed; delivery requeued" : "raw handler failed; retrying in process",
        );
        if (giveBack) {
          delivery.nack(true);
          break;
        }
        await pause(delayMs);
        delayMs = Math.min(delayMs * 2, maxDelayMs);
      }
    }
    processedCounter().add(1, { queue, outcome });
  });
}
