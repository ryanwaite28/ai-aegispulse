// NotificationDispatch (FR-NOTIF-01, FR-NOTIF-02; spec FR-NOTIF-01-02). Stateless apart from the dedup window:
//   notification.requested → validate → same key pushed in the last 10 min? done → render the template → push.
// Failures surface as the kit's classes: the push service down or slow → TransientError (retry tiers, then DLQ); the
// push service refusing the request → PermanentError (DLQ); a request that is not valid → PoisonMessageError.
// Nothing of the variables is logged: the template id, the severity and the message id only.
import type { CanonicalEnvelope } from "@aegispulse/contracts/generated/ts/envelope.ts";
import { PoisonMessageError } from "@aegispulse/ts-platform/errors";
import type { Logger } from "@aegispulse/ts-platform/logging";
import { getMeter } from "@aegispulse/ts-platform/telemetry";
import { DEDUP_WINDOW_MS, InvalidNotificationError, render, requestOf, type Push } from "../domain/notification.js";

export const NOTIFICATION_EVENT = "notification.requested";
/** Keys remembered at once. Beyond it the oldest go first; a forgotten key can at worst push twice. */
const MAX_REMEMBERED = 10_000;

/** The push service (implemented in clients/ntfy.client.ts). Throws the kit's Transient/PermanentError. */
export interface PushPort {
  publish(push: Push): Promise<void>;
}

export type DispatchOutcome = "pushed" | "duplicate" | "disabled";

export interface NotificationDispatchDeps {
  /** `undefined`: no push service is configured for this environment; requests are acknowledged and counted. */
  readonly push: PushPort | undefined;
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
    const push = render(request, this.deps.consoleUrl);
    const done = (outcome: DispatchOutcome): DispatchOutcome => {
      this.counter.add(1, { template: request.templateId, outcome });
      this.deps.logger.info(
        { templateId: request.templateId, severity: request.severity, messageId: push.id, outcome },
        "notification.dispatch",
      );
      return outcome;
    };
    if (this.deps.push === undefined) return done("disabled");
    const now = this.now();
    const last = this.pushed.get(request.notificationKey);
    if (last !== undefined && now - last < DEDUP_WINDOW_MS) return done("duplicate");
    // Remembered only after the push went out: a failed push is retried by the broker, not swallowed as a duplicate.
    await this.deps.push.publish(push);
    this.remember(request.notificationKey, now);
    return done("pushed");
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
