import { describe, expect, it } from "vitest";
import { TransientError } from "@aegispulse/ts-platform/errors";
import type { InternalServiceClient } from "@aegispulse/ts-platform/http-client";
import { ScannerClient } from "./scanner-client.js";

const request = {
  tenantId: "0193f0a0-0000-7000-8000-000000000001",
  eventId: "0193f0a0-0000-7000-8000-0000000000e1",
  revision: 1,
  eventType: "external.market.alert",
  fields: { title: "Trading halt" },
};
const good = {
  sensitivity: "CONFIDENTIAL",
  categories: ["REGULATORY"],
  severity: "CRITICAL",
  confidence: 0.65,
  classifierVersion: "sensitivity-stub-v0",
  spans: [{ field: "title", start: 0, end: 12, category: "REGULATORY" }],
};

function client(answer: unknown): { scanner: ScannerClient; calls: unknown[][] } {
  const calls: unknown[][] = [];
  const stub = {
    invoke: (...args: unknown[]) => {
      calls.push(args);
      return Promise.resolve(answer);
    },
  } as unknown as InternalServiceClient<"scanner">;
  return { scanner: new ScannerClient(stub), calls };
}

describe("ScannerClient", () => {
  it("FR-CLS-03 asks scanner.scan with the text fields and keeps the labels of the answer, not the spans", async () => {
    const { scanner, calls } = client(good);
    expect(await scanner.scan(request)).toEqual({
      sensitivity: "CONFIDENTIAL",
      categories: ["REGULATORY"],
      severity: "CRITICAL",
      confidence: 0.65,
      classifierVersion: "sensitivity-stub-v0",
    });
    expect(calls).toEqual([["scan", request, { idempotent: true }]]);
  });

  it.each([
    ["a severity off the scale", { ...good, severity: "URGENT" }],
    ["a sensitivity off the scale", { ...good, sensitivity: "SECRET" }],
    ["a confidence above 1", { ...good, confidence: 1.2 }],
    ["an unknown category", { ...good, categories: ["GOSSIP"] }],
    ["no classifier version", { ...good, classifierVersion: "" }],
    ["nothing", null],
  ])("FR-CLS-04 %s is not a scan result: the answer is never applied", async (_name, answer) => {
    await expect(client(answer).scanner.scan(request)).rejects.toBeInstanceOf(TransientError);
  });
});
