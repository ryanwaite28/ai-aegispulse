// FR-SSE-01 feed client against RabbitMQ 4 with the contract topology and svc_gateway's generated grants (ADR-0018,
// L-3): the client declares its exclusive per-pod queue and bindings (never exchanges), hands on valid envelopes from
// allowed producers, drops the rest, and re-declares the queue after the broker closes its connection.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Writable } from "node:stream";
import amqp from "amqplib";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { CanonicalEnvelope } from "@aegispulse/contracts/generated/ts/envelope.ts";
import {
  consumeFeed,
  createFeedClient,
  dynamicQueue,
  parseEnvelope,
  type AegisFeedClient,
} from "../../src/amqp/index.js";
import { createLogger } from "../../src/logging/index.js";
import { sampleEnvelope } from "../fixtures.js";
import { startBroker, type BrokerEnv } from "./env.js";

const broker_dir = join(
  fileURLToPath(new URL(".", import.meta.url)),
  "..",
  "..",
  "..",
  "contracts",
  "generated",
  "broker",
);
const logger = createLogger({
  service: "gateway",
  version: "test",
  env: "local",
  destination: new Writable({ write: (_c, _e, cb) => cb() }),
});

let broker: BrokerEnv;
let gatewayUrl: string;
let admin: amqp.ChannelModel;
let adminCh: amqp.ConfirmChannel;

function grants(file: string): string[][] {
  return readFileSync(join(broker_dir, file), "utf8")
    .split("\n")
    .filter((l) => l.startsWith("svc_gateway "))
    .map((l) => l.split(" "));
}

beforeAll(async () => {
  broker = await startBroker();
  const password = "feed-test-password";
  await broker.ctl("add_user", "svc_gateway", password);
  for (const [, configure, write, read] of grants("vhost-permissions.txt")) {
    await broker.ctl("set_permissions", "-p", "/", "svc_gateway", configure ?? "^$", write ?? "^$", read ?? "^$");
  }
  for (const [, exchange, write, read] of grants("topic-permissions.txt")) {
    await broker.ctl("set_topic_permissions", "-p", "/", "svc_gateway", exchange ?? "", write ?? "^$", read ?? "^$");
  }
  const url = new URL(broker.adminUrl);
  url.username = "svc_gateway";
  url.password = password;
  gatewayUrl = url.toString();
  admin = await amqp.connect(broker.adminUrl);
  adminCh = await admin.createConfirmChannel();
}, 300_000);

afterAll(async () => {
  await admin?.close();
  await broker?.stop();
});

async function publish(exchange: string, envelope: CanonicalEnvelope | Buffer, userId: string): Promise<void> {
  const content = Buffer.isBuffer(envelope) ? envelope : Buffer.from(JSON.stringify(envelope));
  const key = Buffer.isBuffer(envelope) ? "file.status.changed" : envelope.eventType;
  adminCh.publish(exchange, key, content, { contentType: "application/json", userId });
  await adminCh.waitForConfirms();
}

async function queueRow(
  name: string,
): Promise<{ consumers: string; messages: string; exclusive: string; autoDelete: string } | undefined> {
  const out = await broker.ctl("list_queues", "-p", "/", "name", "consumers", "messages", "exclusive", "auto_delete");
  const row = out
    .split("\n")
    .map((l) => l.trim().split(/\s+/))
    .find((cols) => cols[0] === name);
  if (row === undefined) return undefined;
  return { consumers: row[1] ?? "", messages: row[2] ?? "", exclusive: row[3] ?? "", autoDelete: row[4] ?? "" };
}

async function until(check: () => boolean, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("condition not met in time");
    await new Promise((r) => setTimeout(r, 100));
  }
}

describe("feed client (FR-SSE-01, ADR-0018 L-3)", () => {
  it("FR-SSE-01 declares its exclusive queue, hands on allowed events, drops the rest, and survives a reconnect", async () => {
    const queue = dynamicQueue("gateway.sse.{podId}", "feed-test-pod");
    const client: AegisFeedClient = createFeedClient({ url: gatewayUrl, service: "gateway", logger, queue });
    await client.init();
    const seen: CanonicalEnvelope[] = [];
    consumeFeed({ client, queue, logger, parse: parseEnvelope, onEnvelope: (e) => seen.push(e) });
    try {
      // Another connection may not even inspect an exclusive queue (RESOURCE_LOCKED), so ask the broker.
      expect(await queueRow(queue.name)).toEqual({
        consumers: "1",
        messages: "0",
        exclusive: "true",
        autoDelete: "true",
      });

      const ok = sampleEnvelope({ eventType: "file.status.changed", source: "service:files" });
      await publish("aegispulse.enrichment", ok, "svc_files");
      // From a principal the contract does not allow for file.status.changed: dropped.
      await publish("aegispulse.enrichment", sampleEnvelope({ eventType: "file.status.changed" }), "svc_cases");
      await publish("aegispulse.enrichment", Buffer.from("not json"), "svc_files");
      // Not bound: never arrives.
      await publish("aegispulse.ingress", sampleEnvelope({ eventType: "file.uploaded" }), "svc_files");
      await until(() => seen.length >= 1);
      await new Promise((r) => setTimeout(r, 500));
      expect(seen.map((e) => e.eventId)).toEqual([ok.eventId]);
      expect((await queueRow(queue.name))?.messages).toBe("0"); // acked on receipt, dropped ones too

      // The broker closes the connection: the exclusive queue goes away, and the client declares it again.
      await broker.ctl("close_all_user_connections", "svc_gateway", "feed-test");
      await until(() => client.state === "ready", 30_000);
      const again = sampleEnvelope({ eventType: "case.opened", source: "service:cases", payload: {} });
      for (let i = 0; i < 50 && seen.length < 2; i++) {
        await publish("aegispulse.domain", again, "svc_cases");
        await new Promise((r) => setTimeout(r, 300));
      }
      expect(seen.map((e) => e.eventType)).toContain("case.opened");
    } finally {
      await client.close({ drainTimeoutMs: 1000 });
    }
    // Auto-delete: the queue is gone with its consumer.
    const probe = await admin.createChannel();
    probe.on("error", () => undefined);
    await expect(probe.checkQueue(queue.name)).rejects.toThrow(/NOT_FOUND/);
  });
});
