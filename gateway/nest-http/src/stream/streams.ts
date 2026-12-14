// The per-pod stream hub (FR-SSE-01/02; spec FR-SSE-01-02-streaming §2.2): one hot feed of envelopes, and per stream
// the tenant/sensitivity filter, projections, heartbeats, the 1 h idle timeout, the per-user limit, a bound on a slow
// client's unsent output, and the shutdown frame. Transport only: no service call, no datastore.
import {
  filter,
  finalize,
  interval,
  map,
  merge,
  type Observable,
  of,
  share,
  startWith,
  Subject,
  switchMap,
  take,
  takeUntil,
  timer,
} from "rxjs";
import type { CanonicalEnvelope } from "@aegispulse/contracts/generated/ts/envelope.ts";
import { DomainError } from "@aegispulse/ts-platform/errors";
import type { Logger } from "@aegispulse/ts-platform/logging";
import { getMeter } from "@aegispulse/ts-platform/telemetry";
import { project, skipReason } from "./projection.js";

/** The frame Nest's @Sse writer accepts (event/id/retry/comment/data). */
export interface StreamFrame {
  readonly type?: string;
  readonly id?: string;
  readonly retry?: number;
  readonly comment?: string;
  readonly data?: unknown;
}

export interface StreamLimits {
  /** FR-SSE-02: concurrent streams per user (per gateway pod, spec §2.2 step 3). */
  readonly perUser: number;
  readonly heartbeatMs: number;
  /** FR-SSE-02: completes after this long without an event frame (heartbeats do not count). */
  readonly idleMs: number;
  /** Frames are dropped for a client while more than this many bytes are still unsent on its socket. */
  readonly maxBacklogBytes: number;
  /** Reconnect delay sent to browsers. */
  readonly retryMs: number;
}

export const STREAM_LIMITS: StreamLimits = {
  perUser: 5,
  heartbeatMs: 15_000,
  idleMs: 60 * 60_000,
  maxBacklogBytes: 1024 * 1024,
  retryMs: 3_000,
};

export interface StreamRequest {
  readonly userKey: string;
  readonly tenantId: string;
  readonly actingAsPlatformAdmin: boolean;
  /** Bytes written to the client's socket and not yet sent. */
  readonly backlog: () => number;
  /**
   * The client's Last-Event-ID (validated by the controller), echoed as the id of the frames that carry no event, so
   * they never reset what the browser resends on reconnect (Nest numbers any frame without an id).
   */
  readonly lastEventId?: string;
}

type CloseReason = "client" | "idle" | "shutdown";

export class StreamHub {
  private readonly feed = new Subject<CanonicalEnvelope>();
  private readonly stopping = new Subject<void>();
  private readonly open = new Map<string, number>();
  private readonly gauge = getMeter().createUpDownCounter("aegispulse_sse_streams", {
    description: "Open SSE streams on this gateway pod",
  });
  private readonly frames = getMeter().createCounter("aegispulse_sse_frames_total", {
    description: "SSE event frames sent, by event type",
  });
  private readonly dropped = getMeter().createCounter("aegispulse_sse_dropped_total", {
    description: "Events not sent to a stream, by reason (unknown_type, slow_client)",
  });

  /** `feedReady`: the broker feed's state; new streams are refused (503) while it is down. */
  constructor(
    private readonly logger: Logger,
    private readonly feedReady: () => boolean,
    private readonly limits: StreamLimits = STREAM_LIMITS,
  ) {}

  publish(envelope: CanonicalEnvelope): void {
    this.feed.next(envelope);
  }

  openStreams(): number {
    let n = 0;
    for (const count of this.open.values()) n += count;
    return n;
  }

  /** Ends every open stream with a `shutdown` frame (NFR-11), before the feed stops. */
  shutdown(): void {
    this.stopping.next();
  }

  /** Throws 429 STREAM_LIMIT or 503 before any frame; the slot is held until the stream ends. */
  stream(request: StreamRequest): Observable<StreamFrame> {
    if (!this.feedReady()) throw new DomainError("DEPENDENCY_UNAVAILABLE", "the event feed is not ready");
    const held = this.open.get(request.userKey) ?? 0;
    if (held >= this.limits.perUser) {
      this.logger.warn({ user: request.userKey }, "sse.limit");
      throw new DomainError("STREAM_LIMIT", `at most ${String(this.limits.perUser)} concurrent streams per user`);
    }
    this.open.set(request.userKey, held + 1);
    this.gauge.add(1);
    const started = Date.now();
    let sent = 0;
    let reason: CloseReason = "client";
    let lastId = request.lastEventId ?? "";
    this.logger.info(
      {
        user: request.userKey,
        tenantId: request.tenantId,
        ...(request.actingAsPlatformAdmin ? { actingAs: "PLATFORM_ADMIN" } : {}),
      },
      "sse.opened",
    );

    const events = this.feed.pipe(
      filter((envelope) => skipReason(envelope, request.tenantId) === undefined),
      map((envelope) => ({ envelope, projection: project(envelope) })),
      filter(({ envelope, projection }) => {
        if (projection === undefined) {
          this.dropped.add(1, { reason: "unknown_type" });
          return false;
        }
        if (request.backlog() > this.limits.maxBacklogBytes) {
          this.dropped.add(1, { reason: "slow_client" });
          this.logger.debug({ eventType: envelope.eventType }, "sse.dropped slow_client");
          return false;
        }
        return true;
      }),
      map(({ envelope, projection }): StreamFrame => ({
        id: envelope.eventId,
        type: envelope.eventType,
        data: projection,
      })),
      share(),
    );
    const idle = events.pipe(
      startWith(null),
      switchMap(() => timer(this.limits.idleMs)),
      take(1),
      map(() => {
        reason = "idle";
      }),
      share(),
    );
    const shutdownFrame = this.stopping.pipe(
      take(1),
      map((): StreamFrame => {
        reason = "shutdown";
        return { type: "shutdown", id: lastId, data: { retry: true } };
      }),
      takeUntil(idle),
    );
    const heartbeats = interval(this.limits.heartbeatMs).pipe(map((): StreamFrame => ({ comment: "heartbeat" })));

    return merge(
      of<StreamFrame>({ comment: "connected", retry: this.limits.retryMs, id: lastId }),
      merge(events, heartbeats).pipe(takeUntil(merge(idle, this.stopping))),
      shutdownFrame,
    ).pipe(
      map((frame) => {
        if (frame.type !== undefined && frame.type !== "shutdown") {
          sent += 1;
          lastId = frame.id ?? lastId;
          this.frames.add(1, { event_type: frame.type });
        }
        return frame;
      }),
      finalize(() => {
        const left = (this.open.get(request.userKey) ?? 1) - 1;
        if (left === 0) this.open.delete(request.userKey);
        else this.open.set(request.userKey, left);
        this.gauge.add(-1);
        this.logger.info(
          { user: request.userKey, tenantId: request.tenantId, reason, durationMs: Date.now() - started, frames: sent },
          "sse.closed",
        );
      }),
    );
  }
}
