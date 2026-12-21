// NotificationDispatch (FR-NOTIF-01, FR-NOTIF-02; spec FR-NOTIF-01-02). Stateless apart from the dedup window:
//   notification.requested → validate → same key pushed in the last 10 min? done → look up a name the template asks
//   for (N-01: the entity's display name; a failed lookup falls back to the id, never holds the push) → render → push.
// Failures surface as the kit's classes: the push service down or slow → TransientError (retry tiers, then DLQ); the
// push service refusing the request → PermanentError (DLQ); a request that is not valid → PoisonMessageError.
// Nothing of the variables is logged: the template id, the severity and the message id only.
import type { CanonicalEnvelope } from "@aegispulse/contracts/generated/ts/envelope.ts";
import { PoisonMessageError } from "@aegispulse/ts-platform/errors";
import type { Logger } from "@aegispulse/ts-platform/logging";
import { getMeter } from "@aegispulse/ts-platform/telemetry";
import {
  DEDUP_WINDOW_MS,
  InvalidNotificationError,
  messageId,
  render,
  requestOf,
  type NotificationRequest,
  type Push,
} from "../domain/notification.js";
import { TEMPLATES } from "../templates/index.js";

export const NOTIFICATION_EVENT = "notification.requested";
/** Keys remembered at once. Beyond it the oldest go first; a forgotten key can at worst push twice. */
const MAX_REMEMBERED = 10_000;

/** The push service (implemented in clients/ntfy.client.ts). Throws the kit's Transient/PermanentError. */
export interface PushPort {
  publish(push: Push): Promise<void>;
}

/** Display names for notification text (registry.getEntityNames). `undefined`: no name a push may carry. */
export interface EntityNamesPort {
  displayName(tenantId: string, entityId: string): Promise<string | undefined>;
}

export type DispatchOutcome = "pushed" | "duplicate" | "disabled";

export interface NotificationDispatchDeps {
  /** `undefined`: no push service is configured for this environment; requests are acknowledged and counted. */
  readonly push: PushPort | undefined;
  /** Where a template's lookup gets its name; without it the push carries the id. */
  readonly names?: EntityNamesPort;
  readonly consoleUrl: string;
  readonly logger: Logger;
  readonly now?: () => number;
}

export class NotificationDispatch {
  private readonly now: () => number;
  /** notificationKey → when it was pushed. In memory: the orchestrator has no datastore (§4.4). */
  private readonly pushed = new Map<string, number>();
  private readonly counter: ReturnType<ReturnType<typeof getMeter>["createCounter"]>;

  constructor(private readonly deps: NotificationDispatchDeps) {
    this.now = deps.now ?? Date.now;
    this.counter = getMeter().createCounter("aegispulse_notifications_total", {
      description: "Notification requests by template and outcome (FR-NOTIF-01)",
    });
  }

  async run(envelope: CanonicalEnvelope): Promise<DispatchOutcome> {
    if (envelope.eventType !== NOTIFICATION_EVENT) {
      throw new PoisonMessageError("ENVELOPE_INVALID", `orchestrator.notify.q received ${envelope.eventType}`);
    }
    let request;
    try {
      request = requestOf(envelope.payload);
    } catch (error: unknown) {
      if (error instanceof InvalidNotificationError) {
        throw new PoisonMessageError("ENVELOPE_INVALID", `${NOTIFICATION_EVENT}: ${error.message}`);
      }
      throw error;
    }
    const id = messageId(request.notificationKey);
    const done = (outcome: DispatchOutcome): DispatchOutcome => {
      this.counter.add(1, { template: request.templateId, outcome });
      this.deps.logger.info(
        { templateId: request.templateId, severity: request.severity, messageId: id, outcome },
        "notification.dispatch",
      );
      return outcome;
    };
    if (this.deps.push === undefined) return done("disabled");
    const now = this.now();
    const last = this.pushed.get(request.notificationKey);
    if (last !== undefined && now - last < DEDUP_WINDOW_MS) return done("duplicate");
    const push: Push = render(request, this.deps.consoleUrl, await this.lookUp(envelope.tenantId, request, id));
    // Remembered only after the push went out: a failed push is retried by the broker, not swallowed as a duplicate.
    await this.deps.push.publish(push);
    this.remember(request.notificationKey, now);
    return done("pushed");
  }

  /** The template's looked-up name, or undefined (render then falls back). Never throws: a name is not worth a retry. */
  private async lookUp(tenantId: string | null, request: NotificationRequest, id: string): Promise<string | undefined> {
    const lookup = TEMPLATES[request.templateId].lookup;
    const entityId = lookup === undefined ? undefined : request.vars[lookup.from];
    if (this.deps.names === undefined || tenantId === null || typeof entityId !== "string") return undefined;
    try {
      return await this.deps.names.displayName(tenantId, entityId);
    } catch (error: unknown) {
      this.deps.logger.warn(
        { templateId: request.templateId, messageId: id, err: error instanceof Error ? error.name : "unknown" },
        "notification.lookup_failed",
      );
      return undefined;
    }
  }

  private remember(key: string, at: number): void {
    this.pushed.delete(key);
    this.pushed.set(key, at);
    for (const [old, when] of this.pushed) {
      if (this.pushed.size <= MAX_REMEMBERED && at - when < DEDUP_WINDOW_MS) break;
      this.pushed.delete(old);
    }
  }
}
