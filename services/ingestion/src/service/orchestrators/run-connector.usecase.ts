// RunConnectorUseCase (FR-CON-02, FR-CON-03; spec FR-CON-01-04 §2.2). One run of one connector is one tenant
// transaction:
//   advisory lock (refused at once when another replica runs it) → the connector, if ACTIVE and due → conditional
//   fetch under the SSRF guard → parse and normalize to AEGIS_MARKET_EVENT_V1 → per item: connector_items row
//   (durable dedup) and, when the row is new, the envelope into the outbox → validators, cursor and schedule.
// Items, events and cursor commit together, so the cursor never runs ahead of what was stored. A feed that fails
// (HTTP status, timeout, guard, parse) is recorded on the connector in the same transaction and the run ends; the
// next poll tries again. The transaction stays open during the fetch: at most the fetch timeout, one connector at a
// time.
import type { Principal } from "@aegispulse/ts-platform/auth";
import { hasRole } from "@aegispulse/ts-platform/auth";
import { DomainError } from "@aegispulse/ts-platform/errors";
import { uuidv7 } from "@aegispulse/ts-platform/ids";
import type { Logger } from "@aegispulse/ts-platform/logging";
import { withTenantTransaction, type OutboxRepository, type SqlPool } from "@aegispulse/ts-platform/outbox";
import { getMeter } from "@aegispulse/ts-platform/telemetry";
import type { ConnectorRunRepository, DueConnector } from "../../db/connector-runs.repository.js";
import { buildConnectorEnvelope, connectorIdempotencyKey } from "../../domain/envelope-builder.js";
import { FeedParseError, parseFeed } from "../../domain/feed.js";
import type { ConnectorRepository } from "../../db/connectors.repository.js";
import type { Connector } from "../../domain/connector.js";
import { connectorPausedNotice, correlationId, producer } from "../events.js";
import { FeedFetchError, type FeedFetchPort, type TenantStatusPort } from "../ports.js";

/** Connectors one scheduled call runs. The rest are still due at the next call. */
export const MAX_CONNECTORS_PER_CALL = 60;
/** FR-CON-04: this many failed runs in a row pause the connector. */
export const PAUSE_AFTER_FAILURES = 5;
/** FR-CON-04: a connector runs on request at most once in this time. */
export const MANUAL_RUN_INTERVAL_MS = 60_000;

export type RunOutcome = "ingested" | "not_modified" | "failed" | "locked" | "not_due" | "tenant_inactive";

export interface RunResult {
  readonly outcome: RunOutcome;
  readonly newEvents: number;
  readonly duplicates: number;
  readonly skipped: number;
  readonly reason?: string | undefined;
  readonly consecutiveFailures?: number | undefined;
  /** This run was the fifth failure in a row: the connector is now PAUSED_ERROR and N-05 was requested. */
  readonly paused?: boolean | undefined;
}

export interface JobRunSummary {
  readonly processedCount: number;
  readonly failedCount: number;
  readonly startedAt: string;
  readonly finishedAt: string;
}

export interface RunConnectorDeps {
  readonly pool: SqlPool;
  readonly runs: ConnectorRunRepository;
  readonly connectors: ConnectorRepository;
  readonly outbox: OutboxRepository;
  readonly feeds: FeedFetchPort;
  readonly tenants: TenantStatusPort;
  readonly version: string;
  readonly logger: Logger;
  readonly now?: () => Date;
}

const NOTHING = { newEvents: 0, duplicates: 0, skipped: 0 } as const;

export class RunConnectorUseCase {
  private readonly now: () => Date;
  /** Created per instance, after startTelemetry() (see IngestWebhookUseCase). */
  private readonly counter: ReturnType<ReturnType<typeof getMeter>["createCounter"]>;

  constructor(private readonly deps: RunConnectorDeps) {
    this.now = deps.now ?? ((): Date => new Date());
    this.counter = getMeter().createCounter("aegispulse_connector_runs_total", {
      description: "Connector runs by outcome (FR-CON-02..04)",
    });
  }

  /**
   * FR-CON-02 `runDueConnectors`: every connector that is due, one after the other. A feed that fails is that
   * connector's state, not a failure of the job; `failedCount` counts runs that could not be carried out at all.
   */
  async runDue(principal: Principal): Promise<JobRunSummary> {
    if (principal.kind !== "service") throw new DomainError("FORBIDDEN", "runDueConnectors is a scheduled action");
    const startedAt = this.now();
    const due = await this.deps.runs.due(this.deps.pool, startedAt, MAX_CONNECTORS_PER_CALL);
    let processed = 0;
    let broken = 0;
    for (const connector of due) {
      try {
        const result = await this.run(connector, false);
        if (result.outcome !== "locked" && result.outcome !== "not_due") processed++;
      } catch (error: unknown) {
        broken++;
        this.deps.logger.error(
          { tenantId: connector.tenantId, connectorId: connector.connectorId, err: error },
          "connector.run.error",
        );
      }
    }
    const finishedAt = this.now();
    this.deps.logger.info(
      { due: due.length, processed, broken, durationMs: finishedAt.getTime() - startedAt.getTime() },
      "connector.run_due",
    );
    return {
      processedCount: processed,
      failedCount: broken,
      startedAt: startedAt.toISOString(),
      finishedAt: finishedAt.toISOString(),
    };
  }

  /**
   * FR-CON-04 `runConnectorNow`: a TENANT_ADMIN runs one of its connectors at once, at most once a minute. The answer
   * is the connector after the run; a feed that failed shows in `lastError` and `consecutiveFailures`, not as an error
   * of this call.
   */
  async runNow(principal: Principal, connectorId: string): Promise<Connector> {
    if (principal.kind !== "user") throw new DomainError("FORBIDDEN", "this action requires a user token");
    if (!hasRole(principal, "TENANT_ADMIN")) throw new DomainError("FORBIDDEN", "TENANT_ADMIN role required");
    const tenantId = principal.tenantId;
    const load = (): Promise<Connector | undefined> =>
      withTenantTransaction(this.deps.pool, tenantId, (tx) => this.deps.connectors.get(tx, connectorId));
    const before = await load();
    if (before === undefined) throw new DomainError("NOT_FOUND", "connector not found");
    if (before.status !== "ACTIVE") {
      throw new DomainError("CONFLICT", "the connector is not active; enable it before running it");
    }
    const throttled = (): DomainError =>
      new DomainError("CONNECTOR_RUN_THROTTLED", "this connector was run less than a minute ago");
    if (before.lastRunAt !== null && this.now().getTime() - Date.parse(before.lastRunAt) < MANUAL_RUN_INTERVAL_MS) {
      throw throttled();
    }
    const result = await this.run({ connectorId, tenantId }, true);
    // Another run holds the connector right now: that is a run within the minute.
    if (result.outcome === "locked") throw throttled();
    if (result.outcome === "tenant_inactive") {
      throw new DomainError("TENANT_SUSPENDED", "tenant is suspended or deactivated");
    }
    const after = await load();
    if (after === undefined) throw new DomainError("NOT_FOUND", "connector not found");
    return after;
  }

  /** One run. `force` runs a connector that is not due yet (the manual run of FR-CON-04). */
  async run(ref: DueConnector, force: boolean): Promise<RunResult> {
    if (!(await this.deps.tenants.isActive(ref.tenantId))) {
      return this.done(ref, { outcome: "tenant_inactive", ...NOTHING });
    }
    const result = await withTenantTransaction(this.deps.pool, ref.tenantId, async (tx): Promise<RunResult> => {
      if (!(await this.deps.runs.tryLock(tx, ref.connectorId))) return { outcome: "locked", ...NOTHING };
      const startedAt = this.now();
      const connector = await this.deps.runs.runnable(tx, ref.connectorId, startedAt, force);
      if (connector === undefined) return { outcome: "not_due", ...NOTHING };
      const nextRunAt = new Date(startedAt.getTime() + connector.intervalMinutes * 60_000);
      const fail = async (reason: string): Promise<RunResult> => {
        const { failures, paused } = await this.deps.runs.recordFailure(tx, connector.id, {
          reason,
          ranAt: startedAt,
          nextRunAt,
          pauseAt: PAUSE_AFTER_FAILURES,
        });
        if (paused) {
          await this.deps.outbox.enqueue(
            tx,
            connectorPausedNotice({
              version: this.deps.version,
              tenantId: connector.tenantId,
              connectorId: connector.id,
              connectorKey: connector.connectorKey,
              failures,
              pausedAt: startedAt,
            }),
          );
        }
        return { outcome: "failed", ...NOTHING, reason, consecutiveFailures: failures, paused };
      };

      let fetched;
      try {
        fetched = await this.deps.feeds.fetch(connector.url, connector.allowedHosts, {
          etag: connector.etag,
          lastModified: connector.lastModified,
        });
      } catch (error: unknown) {
        if (error instanceof FeedFetchError) return fail(error.reason);
        throw error;
      }
      if (fetched.kind === "not_modified") {
        await this.deps.runs.recordSuccess(tx, connector.id, {
          etag: connector.etag,
          lastModified: connector.lastModified,
          newestPublishedAt: undefined,
          ranAt: startedAt,
          nextRunAt,
        });
        return { outcome: "not_modified", ...NOTHING };
      }

      let feed;
      try {
        feed = parseFeed(connector.kind, fetched.body, connector.category, connector.mapping);
      } catch (error: unknown) {
        if (error instanceof FeedParseError) return fail(`PARSE_${error.reason}`);
        throw error;
      }
      const fetchedAt = startedAt.toISOString();
      let newEvents = 0;
      for (const event of feed.events) {
        const eventId = uuidv7(startedAt.getTime());
        const isNew = await this.deps.runs.insertItem(tx, {
          tenantId: connector.tenantId,
          connectorId: connector.id,
          idempotencyKey: connectorIdempotencyKey(connector.connectorKey, event),
          eventId,
          externalId: event.externalId,
          publishedAt: event.publishedAt,
        });
        if (!isNew) continue;
        const envelope = buildConnectorEnvelope({
          eventId,
          correlationId: correlationId(eventId),
          tenantId: connector.tenantId,
          connectorId: connector.id,
          connectorKey: connector.connectorKey,
          fetchedAt,
          producer: producer(this.deps.version),
          trustLevel: connector.trustLevel,
          event,
        });
        await this.deps.outbox.enqueue(tx, {
          exchange: "aegispulse.ingress",
          routingKey: envelope.eventType,
          envelope,
        });
        newEvents++;
      }
      await this.deps.runs.recordSuccess(tx, connector.id, {
        etag: fetched.etag,
        lastModified: fetched.lastModified,
        newestPublishedAt: feed.newestPublishedAt,
        ranAt: startedAt,
        nextRunAt,
      });
      return { outcome: "ingested", newEvents, duplicates: feed.events.length - newEvents, skipped: feed.skipped };
    });
    return this.done(ref, result);
  }

  private done(ref: DueConnector, result: RunResult): RunResult {
    this.counter.add(1, { outcome: result.outcome });
    this.deps.logger.info({ tenantId: ref.tenantId, connectorId: ref.connectorId, ...result }, "connector.run");
    return result;
  }
}
