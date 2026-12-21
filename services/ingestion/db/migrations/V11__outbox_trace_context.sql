-- NFR-07 (PROJECT.md §6.6, §7.0, clarification 2026-12-21): the W3C trace context (traceparent/tracestate) of the
-- transaction that enqueued the row. The relay publishes the row inside a PRODUCER span with this parent, so the
-- consumers continue the request's trace. Null for rows written before this migration and for untraced callers.
ALTER TABLE ingestion.outbox_events ADD COLUMN trace_context JSONB;
