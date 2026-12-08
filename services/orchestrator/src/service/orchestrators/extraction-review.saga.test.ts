import { randomUUID } from "node:crypto";
import { Writable } from "node:stream";
import { describe, expect, it } from "vitest";
import type { CanonicalEnvelope } from "@aegispulse/contracts/generated/ts/envelope.ts";
import { PoisonMessageError, TransientError } from "@aegispulse/ts-platform/errors";
import { createLogger } from "@aegispulse/ts-platform/logging";
import { ExtractionReviewSaga, type ExtractionReviewPorts, type OpenReviewCase } from "./extraction-review.saga.js";

const lines: string[] = [];
const logger = createLogger({
  service: "orchestrator",
  version: "test",
  env: "local",
  destination: new Writable({
    write: (chunk: Buffer, _e, cb) => {
      lines.push(chunk.toString());
      cb();
    },
  }),
});
const TENANT = randomUUID();
const FILE = randomUUID();

function envelope(
  overrides: Partial<CanonicalEnvelope> = {},
  payload: Record<string, unknown> = {},
): CanonicalEnvelope {
  return {
    eventId: randomUUID(),
    correlationId: `corr-${randomUUID()}`,
    causationId: null,
    tenantId: TENANT,
    schemaVersion: "1.0.0",
    eventType: "doc.extraction.review_required",
    source: "service:files",
    producer: "aegispulse-files@abc1234",
    occurredAt: new Date().toISOString(),
    ingestedAt: new Date().toISOString(),
    idempotencyKey: `files:${FILE}`,
    classification: { sensitivity: "CONFIDENTIAL", status: "INGESTED" },
    payload: {
      fileId: FILE,
      extractorVersion: "extract-1.1.0",
      eventTypeGuess: "OTHER",
      mentionedEntities: ["Borealis Analytics Ltd."],
      redFlags: [],
      confidence: 0.2,
      textExcerpt: "NOTICE OF ENFORCEMENT ACTION against a named person",
      ...payload,
    },
    ...overrides,
  } as CanonicalEnvelope;
}

function ports(overrides: Partial<ExtractionReviewPorts> = {}): ExtractionReviewPorts & { opened: OpenReviewCase[] } {
  const opened: OpenReviewCase[] = [];
  return {
    opened,
    tenantStatus: () => Promise.resolve("ACTIVE"),
    openCase: (input) => {
      opened.push(input);
      return Promise.resolve({ id: "case-1", caseNumber: "AP-2026-000001", status: "ENRICHING" });
    },
    ...overrides,
  };
}

describe("ExtractionReviewSaga (FR-DOC-04, FR-CASE-01)", () => {
  it("FR-DOC-04 opens one EXTRACTION_REVIEW case that points at the file, idempotent by file and extractor version", async () => {
    const p = ports();
    const e = envelope();
    expect(await new ExtractionReviewSaga(p, logger).run(e)).toEqual({ outcome: "opened", caseId: "case-1" });
    expect(p.opened).toEqual([
      {
        tenantId: TENANT,
        caseType: "EXTRACTION_REVIEW",
        severity: "LOW",
        triggerEventId: e.eventId,
        triggerFileId: FILE,
        openIdempotencyKey: `extraction-review:${FILE}:extract-1.1.0`,
      },
    ]);
  });

  it("FR-DOC-04 a redelivery and a replayed event (new eventId) ask for the same case key", async () => {
    const p = ports();
    const saga = new ExtractionReviewSaga(p, logger);
    const first = envelope();
    await saga.run(first);
    await saga.run(first);
    await saga.run(envelope());
    expect(new Set(p.opened.map((o) => o.openIdempotencyKey)).size).toBe(1);
    // A later extractor version is a new review of the same file.
    await saga.run(envelope({}, { extractorVersion: "extract-2.0.0" }));
    expect(new Set(p.opened.map((o) => o.openIdempotencyKey)).size).toBe(2);
  });

  it("FR-DOC-06 nothing from the document reaches the case request or the logs", async () => {
    lines.length = 0;
    const p = ports();
    await new ExtractionReviewSaga(p, logger).run(envelope());
    const said = JSON.stringify(p.opened) + lines.join("");
    expect(said).not.toContain("ENFORCEMENT");
    expect(said).not.toContain("Borealis");
    expect(lines.join("")).toContain("extraction review case open");
  });

  it.each(["SUSPENDED", "DEACTIVATED"] as const)(
    "FR-TEN-02 a %s tenant gets no case: acknowledged with a warning",
    async (status) => {
      lines.length = 0;
      const p = ports({ tenantStatus: () => Promise.resolve(status) });
      expect(await new ExtractionReviewSaga(p, logger).run(envelope())).toEqual({
        outcome: "suppressed",
        tenantStatus: status,
      });
      expect(p.opened).toEqual([]);
      expect(lines.join("")).toContain("extraction review case suppressed: tenant not active");
    },
  );

  it.each([
    ["another event type", envelope({ eventType: "doc.extraction.completed" })],
    ["no tenant", envelope({ tenantId: null })],
    ["no fileId", envelope({}, { fileId: undefined })],
    ["a fileId that is not a UUID", envelope({}, { fileId: "../../etc/passwd" })],
    ["no extractor version", envelope({}, { extractorVersion: "" })],
    ["an extractor version with other characters", envelope({}, { extractorVersion: "extract 1:0" })],
  ])("FR-DOC-04 %s is poison: no dependency is called", async (_name, bad) => {
    let called = 0;
    const p = ports({
      tenantStatus: () => {
        called += 1;
        return Promise.resolve("ACTIVE");
      },
    });
    await expect(new ExtractionReviewSaga(p, logger).run(bad)).rejects.toBeInstanceOf(PoisonMessageError);
    expect([called, p.opened.length]).toEqual([0, 0]);
  });

  it("FR-DOC-04 a dependency failure is passed on for the queue's retry tiers", async () => {
    const down = new TransientError("DEPENDENCY_UNAVAILABLE", "cases timed out");
    const p = ports({ openCase: () => Promise.reject(down) });
    await expect(new ExtractionReviewSaga(p, logger).run(envelope())).rejects.toBe(down);
    const registryDown = ports({ tenantStatus: () => Promise.reject(down) });
    await expect(new ExtractionReviewSaga(registryDown, logger).run(envelope())).rejects.toBe(down);
    expect(registryDown.opened).toEqual([]);
  });
});
