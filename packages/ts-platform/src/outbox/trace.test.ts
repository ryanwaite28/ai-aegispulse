// NFR-07: an outbox row carries the enqueuing transaction's trace context, and the relay publishes it in a PRODUCER
// span that continues that trace, so a consumer's spans join the request's trace tree.
import { context, propagation, SpanKind, trace } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { W3CTraceContextPropagator } from "@opentelemetry/core";
import { InMemorySpanExporter, SimpleSpanProcessor, TracerProvider } from "@opentelemetry/sdk-trace";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { injectTraceHeaders, withSpan } from "../telemetry/index.js";
import { captureTraceContext, publishInTrace } from "./index.js";

const exporter = new InMemorySpanExporter();
const provider = new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter })] });

beforeAll(() => {
  context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
  propagation.setGlobalPropagator(new W3CTraceContextPropagator());
  trace.setGlobalTracerProvider(provider);
});

afterAll(async () => {
  await provider.shutdown();
  trace.disable();
  propagation.disable();
  context.disable();
});

beforeEach(() => exporter.reset());

/** What the AMQP publish hook would write into the message headers, inside the active context. */
async function publishedTraceparent(): Promise<string> {
  const headers: Record<string, unknown> = {};
  injectTraceHeaders(headers);
  return Promise.resolve(String(headers["traceparent"]));
}

const traceIdOf = (traceparent: string): string => traceparent.split("-")[1] ?? "";

describe("outbox trace continuation (NFR-07)", () => {
  it("NFR-07 captures the active trace context at enqueue and nothing outside a span", async () => {
    expect(captureTraceContext()).toBeNull();
    await withSpan("request", {}, async (span) => {
      const captured = captureTraceContext();
      expect(captured).not.toBeNull();
      expect(traceIdOf(captured?.["traceparent"] ?? "")).toBe(span.spanContext().traceId);
      return Promise.resolve();
    });
  });

  it("NFR-07 publishes a stored row in a PRODUCER span that continues the enqueuing trace", async () => {
    let stored: Record<string, string> | null = null;
    let requestSpanId = "";
    let requestTraceId = "";
    await withSpan("POST /webhooks/:sourceKey", {}, async (span) => {
      stored = captureTraceContext();
      requestSpanId = span.spanContext().spanId;
      requestTraceId = span.spanContext().traceId;
      return Promise.resolve();
    });
    exporter.reset();

    // The relay runs later, outside the request (here: in the root context).
    const traceparent = await publishInTrace(
      { routingKey: "external.regulatory.published", eventId: "e-1", traceContext: stored },
      publishedTraceparent,
    );

    expect(traceIdOf(traceparent)).toBe(requestTraceId);
    const [producer] = exporter.getFinishedSpans();
    expect(producer?.name).toBe("external.regulatory.published publish");
    expect(producer?.kind).toBe(SpanKind.PRODUCER);
    expect(producer?.spanContext().traceId).toBe(requestTraceId);
    expect(producer?.parentSpanContext?.spanId).toBe(requestSpanId);
    // The consumer continues from the PRODUCER span, not from the request span directly.
    expect(traceparent.split("-")[2]).toBe(producer?.spanContext().spanId);
  });

  it("NFR-07 a row without a stored context is published in a trace of its own", async () => {
    const traceparent = await publishInTrace(
      { routingKey: "file.uploaded", eventId: "e-2", traceContext: null },
      publishedTraceparent,
    );
    const [producer] = exporter.getFinishedSpans();
    expect(producer?.parentSpanContext).toBeUndefined();
    expect(traceIdOf(traceparent)).toBe(producer?.spanContext().traceId);
  });
});
