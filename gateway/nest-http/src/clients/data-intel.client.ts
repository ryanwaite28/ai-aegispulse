// Typed data-intel client (ADR-0002). Forwards the caller's bearer token and X-Aegis-Tenant unchanged; data-intel
// authorizes (contract roles, PLATFORM_ADMIN names the tenant) and owns every rule (FR-INTEL-05).
import type { components } from "@aegispulse/contracts/generated/ts/openapi/data-intel.ts";
import {
  InternalServiceClient,
  type ActionOf,
  type PayloadOf,
  type SuccessEnvelope,
} from "@aegispulse/ts-platform/http-client";
import type { Config } from "../config.js";
import type { Forward } from "./registry.client.js";

export type DataIntelSchemas = components["schemas"];

/** §6.5 per-call timeout for analytics reads. */
const DATA_INTEL_TIMEOUT_MS = 5_000;

export class DataIntelClient {
  private readonly api: InternalServiceClient<"dataIntel">;

  constructor(config: Config) {
    this.api = new InternalServiceClient("dataIntel", {
      name: "data-intel",
      baseUrl: config.DATA_INTEL_URL,
      timeoutMs: DATA_INTEL_TIMEOUT_MS,
    });
  }

  async call<A extends ActionOf<"dataIntel">, R>(
    action: A,
    payload: PayloadOf<"dataIntel", A>,
    forward: Forward,
  ): Promise<SuccessEnvelope<R>> {
    return (await this.callWithStatus<A, R>(action, payload, forward)).envelope;
  }

  /** As `call`, with data-intel's 2xx status (recordEvalRun: 201 new, 200 already recorded). */
  async callWithStatus<A extends ActionOf<"dataIntel">, R>(
    action: A,
    payload: PayloadOf<"dataIntel", A>,
    forward: Forward,
  ): Promise<{ status: number; envelope: SuccessEnvelope<R> }> {
    const headers: Record<string, string> = {};
    if (forward.tenant !== undefined) headers["x-aegis-tenant"] = forward.tenant;
    return this.api.invokeWithStatus<A, R>(action, payload, {
      ...(forward.authorization === undefined ? {} : { authorization: forward.authorization }),
      headers,
    });
  }

  async close(): Promise<void> {
    await this.api.close();
  }
}
