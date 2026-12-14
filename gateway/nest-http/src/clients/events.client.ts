// Typed events client (ADR-0002). Forwards the caller's bearer token and X-Aegis-Tenant unchanged; the events service
// authorizes (contract roles, restricted tier for COMPLIANCE_AUDITOR only) and owns every rule.
import type { components } from "@aegispulse/contracts/generated/ts/openapi/events.ts";
import {
  InternalServiceClient,
  type ActionOf,
  type PayloadOf,
  type SuccessEnvelope,
} from "@aegispulse/ts-platform/http-client";
import type { Config } from "../config.js";
import type { Forward } from "./registry.client.js";

export type EventsSchemas = components["schemas"];

/** §6.5 per-call timeout for archive reads. */
const EVENTS_TIMEOUT_MS = 3_000;

export class EventsClient {
  private readonly api: InternalServiceClient<"events">;

  /** `gatewayToken` returns the gateway's own SERVICE token (shared with the registry client), used by `openDeadLetters`. */
  constructor(
    config: Config,
    private readonly gatewayToken: () => Promise<string> = () =>
      Promise.reject(new Error("no SERVICE token configured for the events client")),
  ) {
    this.api = new InternalServiceClient("events", {
      name: "events",
      baseUrl: config.EVENTS_URL,
      timeoutMs: EVENTS_TIMEOUT_MS,
    });
  }

  /**
   * FR-TXN-06 (owner decision 2026-12-14, §5.7.4): whether `eventId` has an OPEN dead letter on `queue` in `tenantId`,
   * asked with the gateway's own SERVICE token so every role reading the transaction gets the same status. Only the
   * yes/no leaves this method; no dead-letter detail reaches the caller.
   */
  async hasOpenDeadLetter(tenantId: string, eventId: string, queue: string): Promise<boolean> {
    const r = await this.api.invokeEnvelope<"listDeadLetters", EventsSchemas["DeadLetterSummary"][]>(
      "listDeadLetters",
      { eventId, queue, status: "OPEN", limit: 1 },
      { authorization: `Bearer ${await this.gatewayToken()}`, headers: { "x-aegis-tenant": tenantId } },
    );
    return r.data.length > 0;
  }

  async call<A extends ActionOf<"events">, R>(
    action: A,
    payload: PayloadOf<"events", A>,
    forward: Forward,
  ): Promise<SuccessEnvelope<R>> {
    const headers: Record<string, string> = {};
    if (forward.tenant !== undefined) headers["x-aegis-tenant"] = forward.tenant;
    if (forward.idempotencyKey !== undefined) headers["idempotency-key"] = forward.idempotencyKey;
    return this.api.invokeEnvelope<A, R>(action, payload, {
      ...(forward.authorization === undefined ? {} : { authorization: forward.authorization }),
      headers,
    });
  }

  async close(): Promise<void> {
    await this.api.close();
  }
}
