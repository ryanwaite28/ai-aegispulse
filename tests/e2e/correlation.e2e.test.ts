// FR-COR-01 and ADR-0028 through the gateway against the compose stack: a webhook that mentions a tracked entity is
// archived with that entity's id; a transaction case on the same entity, once escalated, gains the webhook's event as
// evidence through the CaseCorrelationSaga.
import { createHmac, randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { BASE_URL, call, world } from "./support/world.js";

async function poll<T>(probe: () => Promise<T | undefined>, what: string, tries = 120): Promise<T> {
  for (let i = 0; i < tries; i++) {
    const v = await probe();
    if (v !== undefined) return v;
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error(`timed out waiting for ${what}`);
}

async function signedWebhook(token: string, body: Record<string, unknown>): Promise<void> {
  const key = `e2e-cor-${randomUUID().slice(0, 8)}`;
  const source = await call("POST", "/v1/webhook-sources", {
    token,
    body: { sourceKey: key, displayName: "E2E correlation" },
  });
  expect(source.status).toBe(201);
  const secret = String(source.body.data?.["signingSecret"]);
  const raw = Buffer.from(JSON.stringify(body));
  const ts = String(Math.floor(Date.now() / 1000));
  const deliveryId = `d-${randomUUID()}`;
  const sig = createHmac("sha256", secret)
    .update(Buffer.concat([Buffer.from(`${ts}.${deliveryId}.`), raw]))
    .digest("hex");
  const res = await fetch(`${BASE_URL}/webhooks/${key}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-aegis-signature": `v1=${sig}`,
      "x-aegis-timestamp": ts,
      "x-aegis-delivery-id": deliveryId,
    },
    body: raw,
  });
  expect(res.status).toBe(202);
}

describe("case correlation over the gateway (FR-COR-01, ADR-0028)", () => {
  it("FR-COR-01 an escalated case on a watchlisted entity gains the events that mention it", async () => {
    const w = await world();
    const admin = w.token("TENANT_ADMIN");
    const analyst = w.token("ANALYST");
    const name = `Corvane ${randomUUID().slice(0, 6)} Holdings`;
    const entity = await call("POST", "/v1/entities", { token: analyst, body: { name, entityType: "ORGANIZATION" } });
    expect(entity.status, JSON.stringify(entity.body.error)).toBe(201);
    const entityId = String(entity.body.data?.["id"]);
    const list = await call("POST", "/v1/watchlists", {
      token: analyst,
      body: { name: `Watch ${name}`, reason: "e2e" },
    });
    expect(list.status).toBe(201);
    const entry = await call("POST", `/v1/watchlists/${String(list.body.data?.["id"])}/entries`, {
      token: analyst,
      body: { entityId },
    });
    expect(entry.status).toBe(201);

    // ADR-0028: the archive resolves the mentioned name to the entity's id.
    const externalId = `e2e-cor-${randomUUID()}`;
    await signedWebhook(admin, {
      externalId,
      category: "MARKET_ALERT",
      title: `Regulator opens an inquiry into ${name}`,
      publishedAt: new Date().toISOString(),
      mentionedEntities: [name],
    });
    const event = await poll(async () => {
      const r = await call("GET", `/v1/events?entity=${entityId}&eventType=external.`, { token: analyst });
      return (
        r.body.data as unknown as { eventId: string; classification: { final_severity: string } }[] | undefined
      )?.[0];
    }, "the webhook's event found by its entity");
    expect(["MEDIUM", "HIGH", "CRITICAL"]).toContain(event.classification.final_severity);

    // A transaction with that counterparty: the watchlist hit drives the case to ESCALATED.
    let caseId: string | null = null;
    for (let i = 0; i < 6 && caseId === null; i++) {
      const tx = await call("POST", "/v1/transactions", {
        token: analyst,
        body: {
          idempotencyKey: `e2e-${randomUUID()}`,
          accountId: `acc-cor-${randomUUID().slice(0, 8)}`,
          counterpartyId: `cp-${randomUUID().slice(0, 8)}`,
          counterpartyName: name,
          amount: "60000.00",
          currency: "EUR",
          country: "IR",
          channel: "WIRE",
          occurredAt: new Date().toISOString(),
        },
      });
      expect(tx.status, JSON.stringify(tx.body.error)).toBe(202);
      const id = String((tx.body.data as unknown as { transactionId: string }).transactionId);
      const done = await poll(async () => {
        const d = (await call("GET", `/v1/transactions/${id}`, { token: analyst })).body.data as unknown as {
          processingStatus: string;
          caseId: string | null;
        };
        return d.processingStatus === "ACCEPTED" ? undefined : d;
      }, "the transaction scored");
      if (done.caseId !== null) {
        const status = await poll(async () => {
          const c = (await call("GET", `/v1/cases/${String(done.caseId)}`, { token: analyst })).body
            .data as unknown as {
            status: string;
          };
          return ["OPEN", "ENRICHING"].includes(c.status) ? undefined : c.status;
        }, "the case evaluated");
        if (status === "ESCALATED") caseId = done.caseId;
      }
    }
    if (caseId === null) throw new Error("no escalated case after 6 transactions");

    const evidence = await poll(async () => {
      const t = (await call("GET", `/v1/cases/${String(caseId)}/timeline`, { token: analyst })).body
        .data as unknown as {
        evidence: { evidenceType: string; evidenceRef: string }[];
      };
      const found = t.evidence.filter((e) => e.evidenceType === "EVENT");
      return found.length > 0 ? found : undefined;
    }, "the event attached as evidence");
    expect(evidence.map((e) => e.evidenceRef)).toContain(event.eventId);
  }, 600_000);

  it("FR-COR-02 an acquisition webhook about a watchlisted entity opens a DOCUMENT_RISK case, once", async () => {
    const w = await world();
    const admin = w.token("TENANT_ADMIN");
    const analyst = w.token("ANALYST");
    const name = `Halvern ${randomUUID().slice(0, 6)} Group`;
    const entity = await call("POST", "/v1/entities", { token: analyst, body: { name, entityType: "ORGANIZATION" } });
    expect(entity.status, JSON.stringify(entity.body.error)).toBe(201);
    const entityId = String(entity.body.data?.["id"]);
    const list = await call("POST", "/v1/watchlists", {
      token: analyst,
      body: { name: `Watch ${name}`, reason: "e2e" },
    });
    const listId = String(list.body.data?.["id"]);
    expect(
      (await call("POST", `/v1/watchlists/${listId}/entries`, { token: analyst, body: { entityId } })).status,
    ).toBe(201);

    // ACQUISITION_ANNOUNCED is HIGH by the rules: a signal (FR-COR-02).
    const body = {
      externalId: `e2e-sig-${randomUUID()}`,
      category: "ACQUISITION_ANNOUNCED",
      title: `${name} agrees to acquire a regional bank`,
      publishedAt: new Date().toISOString(),
      mentionedEntities: [name],
    };
    await signedWebhook(admin, body);
    const opened = await poll(async () => {
      const r = await call("GET", `/v1/cases?caseType=DOCUMENT_RISK&entityId=${entityId}&limit=10`, { token: analyst });
      const items = r.body.data as unknown as {
        id: string;
        caseType: string;
        primaryEntityIds: string[];
        triggerEventId: string;
      }[];
      return items.length > 0 ? items : undefined;
    }, "a DOCUMENT_RISK case for the entity");
    expect(opened).toHaveLength(1);
    expect(opened[0]).toMatchObject({ caseType: "DOCUMENT_RISK", primaryEntityIds: [entityId] });
    const [event] = (await call("GET", `/v1/events?entity=${entityId}&eventType=external.`, { token: analyst })).body
      .data as unknown as { eventId: string }[];
    expect(opened[0]?.triggerEventId).toBe(event?.eventId);

    // A second signal on the same entity finds the open case: it is re-evaluated with the new event, no new case.
    await signedWebhook(admin, {
      ...body,
      externalId: `e2e-sig-${randomUUID()}`,
      title: `${name} completes the acquisition`,
    });
    const evidence = await poll(async () => {
      const t = (await call("GET", `/v1/cases/${String(opened[0]?.id)}/timeline`, { token: analyst })).body
        .data as unknown as {
        evidence: { evidenceType: string; evidenceRef: string }[];
      };
      const events = t.evidence.filter((e) => e.evidenceType === "EVENT");
      return events.length >= 1 ? events : undefined;
    }, "the second event attached to the open case");
    expect(evidence.length).toBeGreaterThanOrEqual(1);
    const after = await call("GET", `/v1/cases?caseType=DOCUMENT_RISK&entityId=${entityId}&limit=10`, {
      token: analyst,
    });
    expect(after.body.data).toHaveLength(1);
  }, 600_000);
});
