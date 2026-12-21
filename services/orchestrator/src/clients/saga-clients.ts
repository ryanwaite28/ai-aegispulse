// The sagas' ports over the typed internal clients (§6.5): registry (settings + watchlists), risk-scoring
// (2 s timeout + breaker), cases. Each call carries the orchestrator's SERVICE token (svc-orchestrator, §5.7.4).
import type { InternalServiceClient } from "@aegispulse/ts-platform/http-client";
import type { TenantSettingsCache } from "@aegispulse/ts-platform/tenant-settings";
import type {
  AttachResult,
  CaseCorrelationPorts,
  CorrelatedEvent,
  EvidenceItem,
} from "../service/orchestrators/case-correlation.saga.js";
import type {
  ClassifiedSignalPorts,
  OpenDocumentRiskCase,
  ReevaluationSummary,
  SignalSeverity,
} from "../service/orchestrators/classified-signal.saga.js";
import type {
  ExtractionReviewPorts,
  OpenReviewCase,
  OpenedCase,
} from "../service/orchestrators/extraction-review.saga.js";
import type { EntityNamesPort } from "../service/notification-dispatch.js";
import type {
  RecordedEvaluation,
  ScoreResult,
  ScoreTransactionPorts,
  TenantSettingsView,
  WatchlistHit,
} from "../service/orchestrators/score-transaction.saga.js";

export class SagaClients
  implements ScoreTransactionPorts, ExtractionReviewPorts, CaseCorrelationPorts, ClassifiedSignalPorts, EntityNamesPort
{
  constructor(
    private readonly settings: TenantSettingsCache,
    private readonly registry: InternalServiceClient<"registry">,
    private readonly scoring: InternalServiceClient<"riskScoring">,
    private readonly cases: InternalServiceClient<"cases">,
    private readonly events: InternalServiceClient<"events">,
  ) {}

  async tenantSettings(tenantId: string): Promise<TenantSettingsView> {
    const t = await this.settings.get(tenantId);
    return {
      status: t.status,
      highValueThresholdUsd: t.highValueThresholdUsd,
      highRiskCountries: t.highRiskCountries,
      demoMode: t.demoMode,
    };
  }

  async checkWatchlists(
    tenantId: string,
    counterpartyId: string,
    counterpartyName: string,
  ): Promise<readonly WatchlistHit[]> {
    const r = await this.registry.invoke<"checkWatchlists", { hits: WatchlistHit[] }>("checkWatchlists", {
      tenantId,
      counterpartyRefs: [{ counterpartyId, counterpartyName }],
    });
    return r.hits;
  }

  score(request: Record<string, unknown>): Promise<ScoreResult> {
    return this.scoring.invoke<"score", ScoreResult>("score", request as never);
  }

  recordRiskEvaluation(input: Record<string, unknown>): Promise<RecordedEvaluation> {
    return this.cases.invoke<"recordRiskEvaluation", RecordedEvaluation>("recordRiskEvaluation", input as never);
  }

  async tenantStatus(tenantId: string): Promise<TenantSettingsView["status"]> {
    return (await this.settings.get(tenantId)).status;
  }

  openCase(input: OpenReviewCase): Promise<OpenedCase> {
    // Opening is idempotent by (tenantId, openIdempotencyKey), so a transient failure may be retried by the client.
    return this.cases.invoke<"openCase", OpenedCase>("openCase", input as never, { idempotent: true });
  }

  searchEventsForEntities(input: {
    tenantId: string;
    entityIds: readonly string[];
    eventTypes: readonly string[];
    since: string;
    limit: number;
  }): Promise<readonly CorrelatedEvent[]> {
    // A read: safe to repeat.
    return this.events.invoke<"searchEventsForEntities", CorrelatedEvent[]>(
      "searchEventsForEntities",
      { ...input, entityIds: [...input.entityIds], eventTypes: [...input.eventTypes] },
      { idempotent: true },
    );
  }

  attachEvidence(input: { tenantId: string; caseId: string; items: readonly EvidenceItem[] }): Promise<AttachResult> {
    // Idempotent by (caseId, evidenceType, evidenceRef) in cases.
    return this.cases.invoke<"attachEvidence", AttachResult>(
      "attachEvidence",
      { tenantId: input.tenantId, caseId: input.caseId, items: [...input.items] },
      { idempotent: true },
    );
  }

  /** FR-NOTIF-02: the name a push may carry (null from the registry for a person or counterparty). */
  async displayName(tenantId: string, entityId: string): Promise<string | undefined> {
    const r = await this.registry.invoke<
      "getEntityNames",
      { names: { entityId: string; displayName: string | null }[] }
    >("getEntityNames", { tenantId, entityIds: [entityId] }, { idempotent: true });
    return r.names.find((n) => n.entityId === entityId)?.displayName ?? undefined;
  }

  async resolveEntities(tenantId: string, mentions: readonly string[]): Promise<readonly string[]> {
    const r = await this.registry.invoke<"resolveEntities", { matches: { entityId: string | null }[] }>(
      "resolveEntities",
      { tenantId, mentions: [...mentions] },
      { idempotent: true },
    );
    return r.matches.map((m) => m.entityId).filter((id): id is string => id !== null);
  }

  async watchlistedEntities(tenantId: string, entityIds: readonly string[]): Promise<readonly string[]> {
    const r = await this.registry.invoke<"checkWatchlists", { hits: WatchlistHit[] }>(
      "checkWatchlists",
      { tenantId, entityIds: [...entityIds] },
      { idempotent: true },
    );
    return r.hits.map((h) => h.entityId);
  }

  reevaluateOpenCases(input: {
    tenantId: string;
    entityIds: readonly string[];
    triggerEventId: string;
    triggerFinalSeverity: SignalSeverity;
  }): Promise<ReevaluationSummary> {
    // Idempotent per (case, trigger event) in cases.
    return this.cases.invoke<"reevaluateOpenCases", ReevaluationSummary>(
      "reevaluateOpenCases",
      { ...input, entityIds: [...input.entityIds] },
      { idempotent: true },
    );
  }

  openDocumentRiskCase(input: OpenDocumentRiskCase): Promise<OpenedCase> {
    // Idempotent by (tenantId, openIdempotencyKey).
    return this.cases.invoke<"openCase", OpenedCase>(
      "openCase",
      { ...input, primaryEntityIds: [...input.primaryEntityIds] },
      { idempotent: true },
    );
  }
}
