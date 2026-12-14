// FR-SSE-01/02: projections, the tenant and RESTRICTED filter, the per-user limit, heartbeats, the idle timeout, the
// slow-client bound and the shutdown frame (StreamHub), without a broker or HTTP.
import { randomUUID } from "node:crypto";
import { Writable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CanonicalEnvelope } from "@aegispulse/contracts/generated/ts/envelope.ts";
import { DomainError } from "@aegispulse/ts-platform/errors";
import { createLogger } from "@aegispulse/ts-platform/logging";
import { project, skipReason } from "./projection.js";
import { StreamHub, STREAM_LIMITS, type StreamFrame } from "./streams.js";

const TENANT = "8a92269a-91aa-4d80-b6fd-093a350304fe";
const OTHER = "1b0a7a43-1f7e-4b4e-9a53-5f1c4c2f6e01";
const logger = createLogger({
  service: "gateway",
  version: "test",
  env: "local",
  level: "fatal",
  destination: new Writable({ write: (_c, _e, cb) => cb() }),
});

function envelope(
  eventType: string,
  payload: Record<string, unknown>,
  over: Partial<CanonicalEnvelope> = {},
): CanonicalEnvelope {
  return {
    eventId: randomUUID(),
    correlationId: `corr-${randomUUID()}`,
    causationId: null,
    tenantId: TENANT,
    schemaVersion: "1.0.0",
    eventType,
    source: "service:test",
    producer: "aegispulse-test@abc1234",
    occurredAt: "2026-12-14T12:00:00Z",
    ingestedAt: "2026-12-14T12:00:00Z",
    idempotencyKey: `k-${randomUUID()}`,
    classification: { sensitivity: "CONFIDENTIAL", status: "INGESTED" },
    payload,
    ...over,
  } as CanonicalEnvelope;
}

describe("projections (FR-SSE-01)", () => {
  it("FR-SSE-01 projections carry ids, status, severity and timestamps only", () => {
    const caseEvent = envelope("case.transitioned", {
      caseId: "c-1", caseNumber: "AP-2026-000001", type: "TRANSACTION_RISK", from: "ENRICHING", to: "ESCALATED",
      severity: "HIGH", version: 3, policyScore: 91, entityIds: ["e-1"], triggerEventId: "t-1",
    }); // prettier-ignore
    expect(project(caseEvent)).toEqual({
      eventId: caseEvent.eventId, eventType: "case.transitioned", occurredAt: "2026-12-14T12:00:00Z",
      correlationId: caseEvent.correlationId, caseId: "c-1", caseNumber: "AP-2026-000001", type: "TRANSACTION_RISK",
      status: "ESCALATED", from: "ENRICHING", severity: "HIGH", version: 3,
    }); // prettier-ignore
    const risk = project(envelope("risk.evaluation.recorded", {
      evaluationId: "v-1", transactionId: "x-1", transactionEventId: "te-1", score: 88, band: "HIGH",
      factors: [{ name: "velocity" }], modelVersion: "m", caseId: "c-2", entityIds: ["e"],
    })); // prettier-ignore
    expect(risk).toMatchObject({ evaluationId: "v-1", transactionId: "x-1", band: "HIGH", caseId: "c-2" });
    expect(risk).not.toHaveProperty("score");
    expect(risk).not.toHaveProperty("factors");
    const doc = project(envelope("doc.extraction.completed", {
      fileId: "f-1", extractorVersion: "x", textExcerpt: "secret text", redFlags: ["MNPI"], mentionedEntities: [],
      confidence: 0.9, eventTypeGuess: "external.ipo.filed",
    })); // prettier-ignore
    expect(doc).toMatchObject({ fileId: "f-1", status: "COMPLETED" });
    expect(JSON.stringify(doc)).not.toContain("secret text");
    const cls = project(envelope("classification.finalized", {
      eventId: "s-1", eventType: "external.ipo.filed", sensitivity: "CONFIDENTIAL", categories: ["MNPI"],
      algorithm_severity: "HIGH", final_severity: "CRITICAL", revision: 2, mentionedEntities: ["Acme"],
    })); // prettier-ignore
    expect(cls).toMatchObject({
      subjectEventId: "s-1",
      severity: "CRITICAL",
      sensitivity: "CONFIDENTIAL",
      revision: 2,
    });
    expect(JSON.stringify(cls)).not.toContain("Acme");
    expect(project(envelope("file.status.changed", { fileId: "f", from: "UPLOADED", to: "VALIDATED" }))).toMatchObject({
      fileId: "f",
      status: "VALIDATED",
    });
    expect(project(envelope("txn.submitted", { amount: 5 }))).toBeUndefined();
  });

  it("FR-SSE-01 RESTRICTED and other tenants' events are never streamed", () => {
    expect(skipReason(envelope("case.opened", {}), TENANT)).toBeUndefined();
    expect(skipReason(envelope("case.opened", {}), OTHER)).toBe("other_tenant");
    expect(skipReason(envelope("case.opened", {}, { tenantId: null }), TENANT)).toBe("other_tenant");
    const restricted = envelope(
      "case.opened",
      {},
      { classification: { sensitivity: "RESTRICTED", status: "INGESTED" } },
    );
    expect(skipReason(restricted, TENANT)).toBe("restricted");
    const subject = envelope("classification.finalized", { sensitivity: "RESTRICTED" });
    expect(skipReason(subject, TENANT)).toBe("restricted");
  });
});

describe("stream hub (FR-SSE-01, FR-SSE-02)", () => {
  let ready = true;
  let hub: StreamHub;
  beforeEach(() => {
    vi.useFakeTimers();
    ready = true;
    hub = new StreamHub(logger, () => ready);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  interface Opened {
    frames: StreamFrame[];
    sub: { unsubscribe(): void };
    done: () => boolean;
  }
  const open = (user = "user:u1", backlog = 0): Opened => {
    const frames: StreamFrame[] = [];
    let done = false;
    const sub = hub
      .stream({ userKey: user, tenantId: TENANT, actingAsPlatformAdmin: false, backlog: () => backlog })
      .subscribe({ next: (f) => frames.push(f), complete: () => (done = true) });
    return { frames, sub, done: () => done };
  };

  it("FR-SSE-02 the sixth stream of a user is refused and a closed one frees its slot", () => {
    const streams = Array.from({ length: 5 }, () => open());
    expect(() => open()).toThrow(DomainError);
    try {
      open();
    } catch (e) {
      expect((e as DomainError).code).toBe("STREAM_LIMIT");
    }
    expect(open("user:u2").frames).toHaveLength(1); // another user is not affected
    streams[0]?.sub.unsubscribe();
    expect(() => open()).not.toThrow();
    expect(hub.openStreams()).toBe(6);
  });

  it("FR-SSE-02 refuses new streams while the feed is down", () => {
    ready = false;
    expect(() => open()).toThrow(/feed is not ready/);
    expect(hub.openStreams()).toBe(0);
  });

  it("FR-SSE-01 streams this tenant's projections with the eventId as id, after a connected comment", () => {
    const s = open();
    const event = envelope("file.status.changed", { fileId: "f", from: "UPLOADED", to: "VALIDATED" });
    hub.publish(event);
    hub.publish(envelope("file.status.changed", { fileId: "g", to: "X" }, { tenantId: OTHER }));
    expect(s.frames).toEqual([
      { comment: "connected", retry: STREAM_LIMITS.retryMs, id: "" },
      { id: event.eventId, type: "file.status.changed", data: expect.objectContaining({ fileId: "f" }) },
    ]);
  });

  it("FR-SSE-02 heartbeats every 15 s, idle completion after 1 h without events", () => {
    const s = open();
    vi.advanceTimersByTime(15_000 * 2);
    expect(s.frames.filter((f) => f.comment === "heartbeat")).toHaveLength(2);
    vi.advanceTimersByTime(30 * 60_000);
    hub.publish(envelope("case.opened", { caseId: "c", to: "OPEN", severity: "LOW" }));
    vi.advanceTimersByTime(59 * 60_000);
    expect(s.done()).toBe(false); // the event restarted the idle clock
    vi.advanceTimersByTime(2 * 60_000);
    expect(s.done()).toBe(true);
    expect(hub.openStreams()).toBe(0);
  });

  it("FR-SSE-02 a slow client misses frames while its unsent output is over the bound", () => {
    const slow = open("user:slow", STREAM_LIMITS.maxBacklogBytes + 1);
    const fast = open("user:fast", 0);
    hub.publish(envelope("case.opened", { caseId: "c", to: "OPEN", severity: "LOW" }));
    expect(slow.frames.filter((f) => f.type !== undefined)).toHaveLength(0);
    expect(fast.frames.filter((f) => f.type !== undefined)).toHaveLength(1);
  });

  it("NFR-11 shutdown ends every stream with a shutdown frame", () => {
    const a = open("user:a");
    const b = open("user:b");
    hub.shutdown();
    for (const s of [a, b]) {
      expect(s.frames.at(-1)).toEqual({ type: "shutdown", id: "", data: { retry: true } });
      expect(s.done()).toBe(true);
    }
    expect(hub.openStreams()).toBe(0);
  });
});
