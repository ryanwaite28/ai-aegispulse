// Mentioned entities → the tenant's entity ids through registry.resolveEntities (FR-ENT-03, ADR-0028), with events'
// own SERVICE token. Outbound transport only.
import type { InternalServiceClient } from "@aegispulse/ts-platform/http-client";
import type { Mentions } from "../domain/mentions.js";
import type { EntityResolverPort } from "../service/archive.service.js";

interface Resolution {
  readonly mention: string;
  readonly entityId: string | null;
}

export class RegistryEntityResolver implements EntityResolverPort {
  constructor(private readonly registry: InternalServiceClient<"registry">) {}

  async resolve(tenantId: string, m: Mentions): Promise<string[]> {
    const r = await this.registry.invoke<"resolveEntities", { matches: Resolution[] }>(
      "resolveEntities",
      { tenantId, mentions: m.mentions, ...(m.tickers.length === 0 ? {} : { tickers: m.tickers }) },
      { idempotent: true },
    );
    return [...new Set(r.matches.map((x) => x.entityId).filter((id): id is string => id !== null))];
  }
}
