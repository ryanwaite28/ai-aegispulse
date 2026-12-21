// FR-NOTIF-01: the dispatcher with a fake push service, and the ntfy client with a fake fetch.
import { Writable } from "node:stream";
import { describe, expect, it } from "vitest";
import type { CanonicalEnvelope } from "@aegispulse/contracts/generated/ts/envelope.ts";
import { PermanentError, PoisonMessageError, TransientError } from "@aegispulse/ts-platform/errors";
import { createLogger } from "@aegispulse/ts-platform/logging";
import { NtfyClient } from "../clients/ntfy.client.js";
import { messageId, type Push } from "../domain/notification.js";
import { NotificationDispatch } from "./notification-dispatch.js";

let logged = "";
const logger = createLogger({
  service: "orchestrator",
  version: "test",
  env: "local",
  destination: new Writable({
    write: (chunk: Buffer, _e, cb) => {
      logged += chunk.toString();
      cb();
    },
  }),
});
const envelope = (payload: unknown, eventType = "notification.requested"): CanonicalEnvelope =>
  ({ eventId: "e", eventType, tenantId: "t", payload }) as unknown as CanonicalEnvelope;
const paused = (key = "N-05:c1:2026-12-08T10:00:00.000Z"): CanonicalEnvelope =>
  envelope({
    templateId: "N-05",
    severity: "MEDIUM",
    notificationKey: key,
    vars: { connectorKey: "sec-press", failures: 5 },
  });
const KEY_MESSAGE = "Connector sec-press paused after 5 failures.";

function harness(failures: Error[] = []): { dispatch: NotificationDispatch; sent: Push[]; clock: { now: number } } {
  const sent: Push[] = [];
  const clock = { now: Date.parse("2026-12-08T10:00:00Z") };
  const dispatch = new NotificationDispatch({
    push: {
      publish: (push) => {
        const failure = failures.shift();
        if (failure !== undefined) return Promise.reject(failure);
        sent.push(push);
        return Promise.resolve();
      },
    },
    consoleUrl: "https://console.example.org",
    logger,
    now: () => clock.now,
  });
  return { dispatch, sent, clock };
}
const name = async (p: Promise<unknown>): Promise<string> => {
  const e = await p.then(
    () => "no error",
    (x: unknown) => x,
  );
  return e instanceof Error ? e.name : String(e);
};

describe("notification dispatch (FR-NOTIF-01)", () => {
  it("FR-NOTIF-01 renders the template and pushes it with its priority and message id", async () => {
    const { dispatch, sent } = harness();
    expect(await dispatch.run(paused())).toBe("pushed");
    expect(sent).toEqual([
      {
        id: messageId("N-05:c1:2026-12-08T10:00:00.000Z"),
        title: "Connector auto-paused",
        message: KEY_MESSAGE,
        priority: 3,
        tags: ["N-05", "medium"],
      },
    ]);
  });

  it("FR-NOTIF-01 the same key within 10 minutes is one push; after the window, or with another key, it is a new one", async () => {
    const { dispatch, sent, clock } = harness();
    expect(await dispatch.run(paused())).toBe("pushed");
    clock.now += 9 * 60_000 + 59_000;
    expect(await dispatch.run(paused())).toBe("duplicate");
    expect(await dispatch.run(paused())).toBe("duplicate");
    expect(sent).toHaveLength(1);
    expect(await dispatch.run(paused("N-05:c2:2026-12-08T10:00:00.000Z"))).toBe("pushed");
    clock.now += 2_000; // 10 min 1 s after the first push
    expect(await dispatch.run(paused())).toBe("pushed");
    expect(sent.map((p) => p.id)).toEqual([sent[0]?.id, messageId("N-05:c2:2026-12-08T10:00:00.000Z"), sent[0]?.id]);
  });

  it("FR-NOTIF-01 a failed push is not remembered: the broker's retry pushes it", async () => {
    const { dispatch, sent } = harness([
      new TransientError("DEPENDENCY_UNAVAILABLE", "the push service did not answer"),
    ]);
    expect(await name(dispatch.run(paused()))).toBe("TransientError");
    expect(sent).toEqual([]);
    expect(await dispatch.run(paused())).toBe("pushed");
    expect(sent).toHaveLength(1);
  });

  it("FR-NOTIF-01 without a push service the request is acknowledged and nothing is sent", async () => {
    const dispatch = new NotificationDispatch({ push: undefined, consoleUrl: "https://console.example.org", logger });
    expect(await dispatch.run(paused())).toBe("disabled");
    expect(await dispatch.run(paused())).toBe("disabled");
  });

  it("FR-NOTIF-01 another event type or an invalid request is a poison message", async () => {
    const { dispatch, sent } = harness();
    const wrongType = dispatch.run(envelope({}, "case.escalated"));
    await expect(wrongType).rejects.toBeInstanceOf(PoisonMessageError);
    const invalid = dispatch.run(envelope({ templateId: "N-05", severity: "MEDIUM", notificationKey: "k", vars: {} }));
    await expect(invalid).rejects.toThrow("vars.connectorKey is missing or not a scalar");
    expect(sent).toEqual([]);
  });

  it("FR-NOTIF-01 no log line carries a variable's value", async () => {
    logged = "";
    const { dispatch } = harness();
    await dispatch.run(
      envelope({
        templateId: "N-01",
        severity: "CRITICAL",
        notificationKey: "N-01:case-1",
        vars: {
          caseId: "0b9f6c1e-1111-4222-8333-444455556666",
          caseNumber: "CASE-2026-000042",
          type: "TRANSACTION_RISK",
          entityName: "Acme Holdings Inc",
          policyScore: 91,
        },
      }),
    );
    expect(logged).toContain("notification.dispatch");
    expect(logged).toContain('"templateId":"N-01"');
    expect(logged).not.toContain("Acme Holdings");
    expect(logged).not.toContain("CASE-2026-000042");
  });
});

describe("N-01 entity name lookup (FR-NOTIF-02)", () => {
  const ENTITY = "5d2a8c1e-3f4b-4c6d-8e9f-0a1b2c3d4e5f";
  const escalated = (vars: Record<string, string | number>): CanonicalEnvelope =>
    envelope({
      templateId: "N-01",
      severity: "CRITICAL",
      notificationKey: `case-escalated:${String(vars["caseId"])}:1`,
      vars: { caseNumber: "AP-2026-000001", type: "TRANSACTION_RISK", policyScore: 85, ...vars },
    });
  function withNames(displayName: (tenantId: string, entityId: string) => Promise<string | undefined>): {
    dispatch: NotificationDispatch;
    sent: Push[];
    asked: string[];
  } {
    const sent: Push[] = [];
    const asked: string[] = [];
    const dispatch = new NotificationDispatch({
      push: { publish: (push) => (sent.push(push), Promise.resolve()) },
      names: {
        displayName: (tenantId, entityId) => {
          asked.push(`${tenantId}/${entityId}`);
          return displayName(tenantId, entityId);
        },
      },
      consoleUrl: "https://console.example.org",
      logger,
    });
    return { dispatch, sent, asked };
  }

  it("FR-NOTIF-02 the push names the entity the registry names, asked within the event's tenant", async () => {
    const { dispatch, sent, asked } = withNames(() => Promise.resolve("Acme Holdings Inc"));
    await dispatch.run(escalated({ caseId: "c1", entityId: ENTITY }));
    expect(asked).toEqual([`t/${ENTITY}`]);
    expect(sent[0]?.message).toBe(
      "AegisPulse ⚠ CRITICAL case AP-2026-000001 (TRANSACTION_RISK) for Acme Holdings Inc — policy score 85. https://console.example.org/cases/c1",
    );
  });

  it("FR-NOTIF-02 no name a push may carry (a person, a counterparty, unknown) or a failed lookup: the id, and the push still goes out", async () => {
    for (const lookup of [() => Promise.resolve(undefined), () => Promise.reject(new Error("registry down"))]) {
      const { dispatch, sent } = withNames(lookup);
      await expect(dispatch.run(escalated({ caseId: "c2", entityId: ENTITY }))).resolves.toBe("pushed");
      expect(sent[0]?.message).toContain(`for ${ENTITY} — policy score 85`);
    }
    expect(logged).not.toContain("registry down");
  });

  it("FR-NOTIF-02 a producer that predates the lookup still sends entityName; a duplicate is not looked up again", async () => {
    const { dispatch, sent, asked } = withNames(() => Promise.resolve("never asked"));
    await dispatch.run(escalated({ caseId: "c3", entityName: "Globex Clearing" }));
    expect(asked).toEqual([]);
    expect(sent[0]?.message).toContain("for Globex Clearing — policy score 85");
    const again = withNames(() => Promise.resolve("Acme Holdings Inc"));
    await again.dispatch.run(escalated({ caseId: "c4", entityId: ENTITY }));
    await again.dispatch.run(escalated({ caseId: "c4", entityId: ENTITY }));
    expect(again.asked).toHaveLength(1);
  });

  it("FR-NOTIF-02 neither entityId nor entityName, or an entityId that is not a uuid, is a poison message", async () => {
    const { dispatch } = withNames(() => Promise.resolve("x"));
    await expect(dispatch.run(escalated({ caseId: "c5" }))).rejects.toBeInstanceOf(PoisonMessageError);
    await expect(dispatch.run(escalated({ caseId: "c6", entityId: "../admin" }))).rejects.toBeInstanceOf(
      PoisonMessageError,
    );
  });
});

describe("ntfy client (FR-NOTIF-01)", () => {
  const push: Push = {
    id: messageId("k"),
    title: "Connector auto-paused",
    message: KEY_MESSAGE,
    priority: 4,
    tags: ["N-05", "high"],
  };
  const client = (
    respond: (url: string, init: RequestInit) => Response | Promise<Response>,
    token?: string,
  ): NtfyClient =>
    new NtfyClient({
      url: "https://ntfy.example.org/",
      topic: "aegispulse-alerts-dev",
      token,
      timeoutMs: 200,
      fetch: ((url: string, init: RequestInit) => Promise.resolve(respond(url, init))) as typeof fetch,
    });

  it("FR-NOTIF-01 publishes JSON to the server with the topic, priority, tags, sequence id and the bearer token", async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    await client((url, init) => {
      calls.push({ url, init });
      return new Response("{}", { status: 200 });
    }, "tk_test").publish(push);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe("https://ntfy.example.org/");
    expect(calls[0]?.init.method).toBe("POST");
    expect(calls[0]?.init.redirect).toBe("error");
    expect(calls[0]?.init.headers).toEqual({ "content-type": "application/json", authorization: "Bearer tk_test" });
    expect(JSON.parse(String(calls[0]?.init.body))).toEqual({
      topic: "aegispulse-alerts-dev",
      title: "Connector auto-paused",
      message: KEY_MESSAGE,
      priority: 4,
      tags: ["N-05", "high"],
      sequence_id: push.id,
    });
    // Without a token no Authorization header is sent.
    const open: RequestInit[] = [];
    await client((_url, init) => {
      open.push(init);
      return new Response("{}", { status: 200 });
    }).publish(push);
    expect(open[0]?.headers).toEqual({ "content-type": "application/json" });
  });

  it.each([
    [500, "TransientError"],
    [503, "TransientError"],
    [429, "TransientError"],
    [408, "TransientError"],
    [401, "PermanentError"],
    [403, "PermanentError"],
    [400, "PermanentError"],
    [413, "PermanentError"],
  ])("FR-NOTIF-01 a %i answer is a %s", async (status, expected) => {
    expect(await name(client(() => new Response("server detail", { status })).publish(push))).toBe(expected);
  });

  it("FR-NOTIF-01 no answer in time, or no connection, is transient and names no address", async () => {
    const never = new NtfyClient({
      url: "https://ntfy.example.org",
      topic: "t",
      token: "tk_test",
      timeoutMs: 50,
      fetch: ((_url: string, init: RequestInit) =>
        new Promise((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => reject(new Error("aborted")));
        })) as typeof fetch,
    });
    const error = await never.publish(push).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(TransientError);
    expect(String((error as Error).message)).not.toContain("ntfy.example.org");
    const refused = new NtfyClient({
      url: "https://ntfy.example.org",
      topic: "t",
      token: undefined,
      fetch: (() => Promise.reject(new Error("connect ECONNREFUSED 10.0.0.9:443"))) as typeof fetch,
    });
    const down = await refused.publish(push).catch((e: unknown) => e);
    expect(down).toBeInstanceOf(TransientError);
    expect((down as Error).message).not.toContain("10.0.0.9");
    expect(down).not.toBeInstanceOf(PermanentError);
  });
});
