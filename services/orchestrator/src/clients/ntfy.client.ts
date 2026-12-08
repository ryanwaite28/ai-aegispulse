// ntfy client (FR-NOTIF-01): one JSON publish per notification, to the configured server and topic, with the
// environment's access token. The message id travels as ntfy's sequence id, so a repeat of the same notification
// (another replica, a restart inside the dedup window) updates the message instead of adding one.
// Outbound transport only: the dispatcher decides what is sent.
import { PermanentError, TransientError } from "@aegispulse/ts-platform/errors";
import type { Push } from "../domain/notification.js";
import type { PushPort } from "../service/notification-dispatch.js";

export interface NtfyOptions {
  readonly url: string;
  readonly topic: string;
  readonly token: string | undefined;
  readonly timeoutMs?: number;
  readonly fetch?: typeof fetch;
}

export class NtfyClient implements PushPort {
  private readonly endpoint: string;
  private readonly timeoutMs: number;
  private readonly fetch: typeof fetch;

  constructor(private readonly options: NtfyOptions) {
    this.endpoint = options.url.replace(/\/+$/, "") + "/";
    this.timeoutMs = options.timeoutMs ?? 5_000;
    this.fetch = options.fetch ?? fetch;
  }

  async publish(push: Push): Promise<void> {
    let response: Response;
    try {
      response = await this.fetch(this.endpoint, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(this.options.token === undefined ? {} : { authorization: `Bearer ${this.options.token}` }),
        },
        body: JSON.stringify({
          topic: this.options.topic,
          title: push.title,
          message: push.message,
          priority: push.priority,
          tags: push.tags,
          sequence_id: push.id,
        }),
        signal: AbortSignal.timeout(this.timeoutMs),
        redirect: "error",
      });
    } catch {
      // Timeout, DNS, connection: no detail, it could repeat the server's address.
      throw new TransientError("DEPENDENCY_UNAVAILABLE", "the push service did not answer");
    }
    await response.body?.cancel();
    if (response.ok) return;
    if (response.status === 408 || response.status === 429 || response.status >= 500) {
      throw new TransientError("DEPENDENCY_UNAVAILABLE", `the push service answered ${String(response.status)}`);
    }
    // 401/403: the token or the topic's access; 400/413: the request. Retrying does not change either.
    throw new PermanentError(
      "DEPENDENCY_UNAVAILABLE",
      `the push service refused the request (${String(response.status)})`,
    );
  }
}
