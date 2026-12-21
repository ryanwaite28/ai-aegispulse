// FR-NOTIF-01 against a real ntfy server in a container: the dispatcher and the client together. Duplicate requests
// within 10 minutes are one push; the message a subscriber reads is the rendered template with its priority.
import { Writable } from "node:stream";
import { GenericContainer, Wait, type StartedTestContainer } from "testcontainers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { CanonicalEnvelope } from "@aegispulse/contracts/generated/ts/envelope.ts";
import { createLogger } from "@aegispulse/ts-platform/logging";
import { NtfyClient } from "../../src/clients/ntfy.client.js";
import { messageId } from "../../src/domain/notification.js";
import { NotificationDispatch } from "../../src/service/notification-dispatch.js";

const logger = createLogger({
  service: "orchestrator",
  version: "test",
  env: "local",
  destination: new Writable({ write: (_c, _e, cb) => cb() }),
});
let ntfy: StartedTestContainer;
let base: string;

interface Message {
  event: string;
  topic: string;
  title?: string;
  message?: string;
  priority?: number;
  tags?: string[];
  sequence_id?: string;
}
/** Everything the topic holds, as a subscriber polling it would read it. */
const messages = async (topic: string): Promise<Message[]> => {
  const text = await (await fetch(`${base}/${topic}/json?poll=1`)).text();
  return text
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as Message)
    .filter((m) => m.event === "message");
};
const request = (key: string, severity = "CRITICAL"): CanonicalEnvelope =>
  ({
    eventId: "e",
    eventType: "notification.requested",
    tenantId: "t",
    payload: {
      templateId: "N-02",
      severity,
      notificationKey: key,
      vars: {
        eventId: "0b9f6c1e-aaaa-4bbb-8ccc-ddddeeeeffff",
        eventType: "external.regulatory.published",
        source: "connector:sec-press",
        sensitivity: "CONFIDENTIAL",
        finalSeverity: severity,
      },
    },
  }) as unknown as CanonicalEnvelope;
const dispatcher = (topic: string, clock: { now: number }): NotificationDispatch =>
  new NotificationDispatch({
    push: new NtfyClient({ url: base, topic, token: undefined }),
    consoleUrl: "https://console.example.org",
    logger,
    now: () => clock.now,
  });

beforeAll(async () => {
  // The service's log line, then its health endpoint: under kubedock a port accepts before the server listens.
  ntfy = await new GenericContainer("binwiederhier/ntfy:v2.38.1")
    .withCommand(["serve"])
    .withExposedPorts(80)
    .withWaitStrategy(Wait.forHttp("/v1/health", 80).forStatusCode(200))
    .withStartupTimeout(180_000)
    .start();
  base = `http://${ntfy.getHost()}:${String(ntfy.getMappedPort(80))}`;
}, 240_000);

afterAll(async () => {
  await ntfy?.stop();
});

describe("notification dispatch against ntfy (FR-NOTIF-01)", () => {
  it("FR-NOTIF-01 a request arrives as one message with the rendered text, priority 5 and its tags", async () => {
    const clock = { now: Date.parse("2026-12-08T10:00:00Z") };
    expect(await dispatcher("it-single", clock).run(request("N-02:event-1"))).toBe("pushed");
    expect(await messages("it-single")).toEqual([
      expect.objectContaining({
        topic: "it-single",
        title: "Event classified RESTRICTED or CRITICAL",
        message:
          "Event external.regulatory.published from connector:sec-press classified CONFIDENTIAL/CRITICAL. https://console.example.org/events/0b9f6c1e-aaaa-4bbb-8ccc-ddddeeeeffff",
        priority: 5,
        tags: ["N-02", "critical"],
        sequence_id: messageId("N-02:event-1"),
      }),
    ]);
  });

  it("FR-NOTIF-01 duplicate requests within 10 minutes are one push; another key, and the same key after the window, push again", async () => {
    const clock = { now: Date.parse("2026-12-08T10:00:00Z") };
    const dispatch = dispatcher("it-dedup", clock);
    expect(await dispatch.run(request("N-02:event-2", "HIGH"))).toBe("pushed");
    for (let n = 0; n < 5; n++) {
      clock.now += 60_000;
      expect(await dispatch.run(request("N-02:event-2", "HIGH"))).toBe("duplicate");
    }
    expect(await messages("it-dedup")).toHaveLength(1);
    expect((await messages("it-dedup"))[0]?.priority).toBe(4);

    expect(await dispatch.run(request("N-02:event-3", "HIGH"))).toBe("pushed");
    clock.now += 6 * 60_000; // 11 minutes after the first push
    expect(await dispatch.run(request("N-02:event-2", "HIGH"))).toBe("pushed");
    const all = await messages("it-dedup");
    expect(all.map((m) => m.sequence_id)).toEqual([
      messageId("N-02:event-2"),
      messageId("N-02:event-3"),
      messageId("N-02:event-2"), // the same sequence id: a subscriber's client shows it in place of the first
    ]);
  });

  it("FR-NOTIF-01 a server that is gone is a transient failure, and the request is pushed once it is back", async () => {
    const clock = { now: Date.parse("2026-12-08T10:00:00Z") };
    const down = new NotificationDispatch({
      push: new NtfyClient({ url: "http://127.0.0.1:9", topic: "it-down", token: undefined, timeoutMs: 1_000 }),
      consoleUrl: "https://console.example.org",
      logger,
      now: () => clock.now,
    });
    const failure = await down.run(request("N-02:event-4")).catch((e: unknown) => e);
    expect((failure as Error).name).toBe("TransientError");
    expect(await dispatcher("it-down", clock).run(request("N-02:event-4"))).toBe("pushed");
    expect(await messages("it-down")).toHaveLength(1);
  });
});
