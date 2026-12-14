// FR-SSE-01 / FR-SSE-02 through the gateway against the stack: two tenants stream concurrently and each sees only its
// own risk evaluation projection (no score, no factors); a user's sixth concurrent stream answers 429 STREAM_LIMIT.
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { BASE_URL, call, world, type TenantWorld } from "./support/world.js";

interface Stream {
  status: number;
  /** Reads until `text` appears in the stream or the deadline passes; returns everything read so far. */
  until: (text: string, timeoutMs?: number) => Promise<string>;
  json: () => Promise<{ error?: { code?: string } }>;
  close: () => void;
}

async function stream(token: string): Promise<Stream> {
  const abort = new AbortController();
  const res = await fetch(`${BASE_URL}/v1/stream`, {
    headers: { authorization: `Bearer ${token}`, accept: "text/event-stream" },
    signal: abort.signal,
  });
  let text = "";
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  return {
    status: res.status,
    json: () => res.json() as Promise<{ error?: { code?: string } }>,
    close: () => abort.abort(),
    until: async (wanted, timeoutMs = 30_000) => {
      reader ??= res.body?.getReader();
      const deadline = Date.now() + timeoutMs;
      while (!text.includes(wanted) && Date.now() < deadline && reader !== undefined) {
        // A read still pending when the stream is aborted rejects later; it must not become an unhandled rejection.
        const next = reader.read().catch(() => ({ done: true as const, value: undefined }));
        const timeout = new Promise<undefined>((r) =>
          setTimeout(() => r(undefined), Math.max(1, deadline - Date.now())),
        );
        const chunk = await Promise.race([next, timeout]);
        if (chunk === undefined || chunk.done) break;
        text += Buffer.from(chunk.value).toString("utf8");
      }
      return text;
    },
  };
}

async function submit(tenant: TenantWorld): Promise<string> {
  const r = await call("POST", "/v1/transactions", {
    token: tenant.users.ANALYST.token,
    body: {
      idempotencyKey: `e2e-sse-${randomUUID()}`,
      accountId: `acc-sse-${randomUUID().slice(0, 8)}`,
      counterpartyId: `cp-${randomUUID().slice(0, 8)}`,
      counterpartyName: "E2E Stream Counterparty",
      amount: "120.00",
      currency: "EUR",
      country: "DE",
      channel: "CARD",
      occurredAt: new Date().toISOString(),
    },
  });
  expect(r.status, JSON.stringify(r.body.error)).toBe(202);
  return (r.body.data as unknown as { transactionId: string }).transactionId;
}

describe("SSE stream over the gateway (FR-SSE-01, FR-SSE-02)", () => {
  it("FR-SSE-01 two tenants streaming concurrently see only their own events", async () => {
    const w = await world();
    const a = await stream(w.a.users.ANALYST.token);
    const b = await stream(w.b.users.ANALYST.token);
    try {
      expect([a.status, b.status]).toEqual([200, 200]);
      await Promise.all([a.until(": connected"), b.until(": connected")]);
      const [txA, txB] = await Promise.all([submit(w.a), submit(w.b)]);
      const [seenA, seenB] = await Promise.all([a.until(txA), b.until(txB)]);
      expect(seenA).toContain(`"transactionId":"${txA}"`);
      expect(seenB).toContain(`"transactionId":"${txB}"`);
      expect(seenA).not.toContain(txB);
      expect(seenB).not.toContain(txA);
      expect(seenA).toContain("event: risk.evaluation.recorded");
      expect(seenA).not.toMatch(/"score"|"factors"/);
    } finally {
      a.close();
      b.close();
    }
  });

  it("FR-SSE-02 the sixth concurrent stream answers 429 STREAM_LIMIT", async () => {
    const w = await world();
    const token = w.a.users.VIEWER.token;
    const open = await Promise.all(Array.from({ length: 5 }, () => stream(token)));
    try {
      expect(open.map((s) => s.status)).toEqual([200, 200, 200, 200, 200]);
      const sixth = await stream(token);
      expect(sixth.status).toBe(429);
      expect((await sixth.json()).error?.code).toBe("STREAM_LIMIT");
    } finally {
      for (const s of open) s.close();
    }
  });
});
