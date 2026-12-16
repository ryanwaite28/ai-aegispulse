// Per-request / per-message context (NFR-07 mandatory fields), propagated with AsyncLocalStorage.
import { AsyncLocalStorage } from "node:async_hooks";

/** What a request did that its one closing log line must state (filled while the request runs). */
export interface RequestTrace {
  /** FR-AUTH-06: a PLATFORM_ADMIN acted on another tenant through X-Aegis-Tenant. */
  actingAs?: { readonly actor: string; readonly tenantId: string };
}

export interface LogContext {
  readonly correlationId?: string;
  readonly tenantId?: string;
  readonly eventId?: string;
  readonly requestId?: string;
  /** Set by the HTTP server for each request; absent for messages and jobs. */
  readonly trace?: RequestTrace;
}

const storage = new AsyncLocalStorage<LogContext>();

/** Runs `fn` with `context` merged over the current context. */
export function runWithContext<T>(context: LogContext, fn: () => T): T {
  const current = storage.getStore();
  return storage.run(current === undefined ? context : { ...current, ...context }, fn);
}

export function getContext(): LogContext {
  return storage.getStore() ?? {};
}

/** FR-AUTH-06: records that the current request acts as PLATFORM_ADMIN on `tenantId` (no-op outside a request). */
export function noteActingAs(actor: string, tenantId: string): void {
  const trace = storage.getStore()?.trace;
  if (trace !== undefined) trace.actingAs = { actor, tenantId };
}
