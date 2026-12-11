// Replay job rules (FR-RPL-01, FR-RPL-04). Pure.
import { DomainError } from "@aegispulse/ts-platform/errors";

export const REPLAY_STATUSES = ["PENDING", "RUNNING", "COMPLETED", "CANCELLED", "FAILED"] as const;
export type ReplayStatus = (typeof REPLAY_STATUSES)[number];
export const MAX_WINDOW_MS = 31 * 24 * 3600 * 1000;
export const MAX_EVENTS = 10_000;

export interface ReplayFilterInput {
  readonly correlationId?: string | undefined;
  readonly eventType?: string | undefined;
  readonly from?: string | undefined;
  readonly to?: string | undefined;
}

/** One of the three filter modes of FR-RPL-01, normalized. */
export type ReplayFilter =
  | { readonly mode: "correlation"; readonly correlationId: string }
  | { readonly mode: "type"; readonly eventType: string; readonly from: Date; readonly to: Date }
  | { readonly mode: "window"; readonly from: Date; readonly to: Date };

const invalid = (message: string): DomainError =>
  new DomainError("REPLAY_FILTER_INVALID", "the replay filter is not valid", {
    details: [{ field: "filter", message }],
  });

/** Exactly one mode: `correlationId` alone; `eventType` with `from` and `to`; or `from` and `to` (≤ 31 days). */
export function replayFilter(f: ReplayFilterInput): ReplayFilter {
  const hasWindow = f.from !== undefined || f.to !== undefined;
  if (f.correlationId !== undefined) {
    if (f.eventType !== undefined || hasWindow) throw invalid("correlationId is a mode of its own");
    return { mode: "correlation", correlationId: f.correlationId };
  }
  if (f.from === undefined || f.to === undefined) throw invalid("from and to are required without a correlationId");
  const from = new Date(f.from);
  const to = new Date(f.to);
  if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime()) || to <= from) {
    throw invalid("from must be before to");
  }
  if (to.getTime() - from.getTime() > MAX_WINDOW_MS) throw invalid("the window is at most 31 days");
  return f.eventType === undefined ? { mode: "window", from, to } : { mode: "type", eventType: f.eventType, from, to };
}

export type ReplayTarget = { readonly kind: "ORIGINAL_ROUTE" } | { readonly kind: "QUEUE"; readonly queue: string };

/**
 * FR-RPL-01 target. A queue target must be on the replay allowlist (spec FR-RPL-01-04 §2.1): a work queue of the
 * topology that a delay route leads back into, apart from the archive (replays of it are what ORIGINAL_ROUTE does)
 * and the dead-letter registry.
 */
export function replayTarget(target: string, isReplayable: (queue: string) => boolean): ReplayTarget {
  if (target === "ORIGINAL_ROUTE") return { kind: "ORIGINAL_ROUTE" };
  const queue = target.startsWith("QUEUE:") ? target.slice("QUEUE:".length) : "";
  if (queue === "" || NOT_REPLAYABLE.has(queue) || !isReplayable(queue)) {
    throw new DomainError("REPLAY_TARGET_NOT_ALLOWED", "this queue is not a replay target", {
      details: [{ field: "target", message: "ORIGINAL_ROUTE or QUEUE: one of the allowlisted work queues" }],
    });
  }
  return { kind: "QUEUE", queue };
}

const NOT_REPLAYABLE = new Set(["events.archive.q", "events.deadletter.q"]);

/**
 * `x-aegis-replay-generation` (FR-RPL-02): seconds since the Unix epoch when the job was created. It grows with every
 * job, fits the INT of processed_messages.replay_generation, and two jobs created in the same second share it, which
 * only means one of two identical replays of an event to a consumer in that second is dropped as a duplicate.
 */
export function replayGeneration(createdAt: Date): number {
  return Math.floor(createdAt.getTime() / 1000);
}

/** FR-RPL-04: a job can be cancelled until it has ended. */
export function cancellable(status: ReplayStatus): boolean {
  return status === "PENDING" || status === "RUNNING";
}
