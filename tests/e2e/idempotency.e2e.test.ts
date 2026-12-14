// FR-EVAL-04 duplicate-event suite over the gateway: a duplicated delivery or submission leaves exactly one archive
// record and no duplicate case transitions. The test names carry the tag `FR-EVAL-04 idempotency`, which the
// evaluation runner counts for the IDEMPOTENCY component (eval/runner/evaluate.py --suite-report). Redelivery of every
// message type inside the services is covered by the integration suites (PROJECT.md §2.20); this is the end-to-end view.
import { createHmac, randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { BASE_URL, call, world } from "./support/world.js";

async function poll<T>(probe: () => Promise<T | undefined>, what: string, tries = 120): Promise<T> {
  for (let i = 0; i < tries; i++) {
    const v = await probe();
    if (v !== undefined) return v;
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`timed out waiting for ${what}`);
}

const settle = (): Promise<void> => new Promise((r) => setTimeout(r, 3000));

interface Archived {
  eventId: string;
  eventType: string;
  status: string;
}

async function archived(token: string, correlationId: string, prefix: string): Promise<Archived[]> {
  const r = await call("GET", `/v1/events?correlationId=${correlationId}&eventType=${prefix}`, { token });
  return (r.body.data ?? []) as unknown as Archived[];
}

describe("duplicate events over the gateway (FR-EVAL-04)", () => {
  it("FR-EVAL-04 idempotency: one webhook event delivered under three delivery ids is archived once", async () => {
    const w = await world();
    const key = `e2e-idem-${randomUUID().slice(0, 8)}`;
    const src = await call("POST", "/v1/webhook-sources", {
      token: w.token("TENANT_ADMIN"),
      body: { sourceKey: key, displayName: "E2E idempotency" },
    });
    expect(src.status).toBe(201);
    const secret = String(src.body.data?.["signingSecret"]);
    const correlationId = `corr-${randomUUID()}`;
    const raw = Buffer.from(
      JSON.stringify({
        externalId: `e2e-idem-${randomUUID()}`,
        category: "MARKET_ALERT",
        title: "E2E: duplicated alert",
        publishedAt: new Date().toISOString(),
        severity: "MEDIUM",
      }),
    );
    const duplicates: boolean[] = [];
    for (let i = 0; i < 3; i++) {
      const ts = String(Math.floor(Date.now() / 1000));
      const deliveryId = `d-${randomUUID()}`;
      const sig = createHmac("sha256", secret)
        .update(Buffer.concat([Buffer.from(`${ts}.${deliveryId}.`), raw]))
        .digest("hex");
      const res = await fetch(`${BASE_URL}/webhooks/${key}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-correlation-id": correlationId,
          "x-aegis-signature": `v1=${sig}`,
          "x-aegis-timestamp": ts,
          "x-aegis-delivery-id": deliveryId,
        },
        body: raw,
      });
      expect(res.status).toBe(202);
      duplicates.push(((await res.json()) as { data: { duplicate: boolean } }).data.duplicate);
    }
    expect(duplicates).toEqual([false, true, true]);
    const viewer = w.token("VIEWER");
    await poll(async () => {
      const found = await archived(viewer, correlationId, "external.");
      return found.length > 0 ? found : undefined;
    }, "the webhook event archived");
    await settle(); // a late duplicate would land now
    expect(await archived(viewer, correlationId, "external.")).toHaveLength(1);
  });

  it("FR-EVAL-04 idempotency: a transaction submitted three times at once is one transaction, one archived event and one case without duplicate transitions", async () => {
    const w = await world();
    const token = w.token("ANALYST");
    const account = `acc-idem-${randomUUID().slice(0, 8)}`;
    // Velocity grows per transaction on one account (65, 65, 65, 70 …): the fourth or so reaches the case threshold.
    let found: { transactionId: string; caseId: string; correlationId: string } | undefined;
    for (let n = 0; n < 6 && found === undefined; n++) {
      const correlationId = `corr-${randomUUID()}`;
      const body = {
        idempotencyKey: `e2e-idem-${randomUUID()}`,
        accountId: account,
        counterpartyId: `cp-${randomUUID().slice(0, 8)}`,
        counterpartyName: "E2E Counterparty",
        amount: "60000.00",
        currency: "EUR",
        country: "IR",
        channel: "WIRE",
        occurredAt: new Date().toISOString(),
      };
      const sent = await Promise.all(
        [0, 1, 2].map(() =>
          call("POST", "/v1/transactions", { token, body, headers: { "x-correlation-id": correlationId } }),
        ),
      );
      expect(sent.map((r) => r.status)).toEqual([202, 202, 202]);
      const ids = new Set(sent.map((r) => (r.body.data as unknown as { transactionId: string }).transactionId));
      expect(ids.size).toBe(1);
      const [transactionId] = [...ids] as [string];
      const done = await poll(async () => {
        const d = (await call("GET", `/v1/transactions/${transactionId}`, { token })).body.data as unknown as {
          processingStatus: string;
          caseId: string | null;
        };
        return d.processingStatus === "ACCEPTED" ? undefined : d;
      }, "the transaction scored");
      if (done.caseId !== null) found = { transactionId, caseId: done.caseId, correlationId };
    }
    if (found === undefined) throw new Error("no case after 6 transactions");
    const { caseId, correlationId } = found;

    expect(await archived(token, correlationId, "txn.submitted")).toHaveLength(1);
    await poll(async () => {
      const c = (await call("GET", `/v1/cases/${caseId}`, { token })).body.data as unknown as { status: string };
      return ["OPEN", "ENRICHING"].includes(c.status) ? undefined : c.status;
    }, "the case evaluated");
    await settle();
    const timeline = (await call("GET", `/v1/cases/${caseId}/timeline`, { token })).body.data as unknown as {
      transitions: { fromStatus: string | null; toStatus: string; triggerRef: string | null; caseVersion: number }[];
    };
    const versions = timeline.transitions.map((t) => t.caseVersion);
    expect(new Set(versions).size).toBe(versions.length);
    // The same trigger applied twice would repeat a step with the same reference (a re-evaluation may legitimately
    // repeat a step, with another trigger).
    const steps = timeline.transitions.map((t) => `${String(t.fromStatus)}→${t.toStatus}@${String(t.triggerRef)}`);
    expect(new Set(steps).size, steps.join(", ")).toBe(steps.length);
    const detail = (await call("GET", `/v1/transactions/${found.transactionId}`, { token })).body.data as unknown as {
      caseId: string | null;
    };
    expect(detail.caseId).toBe(caseId);
  }, 300_000);
});
