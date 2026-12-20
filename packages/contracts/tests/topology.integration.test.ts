// Real RabbitMQ 4 via Testcontainers (no broker mocks — PROJECT.md §12 rule 10).
import { RabbitMQContainer, type StartedRabbitMQContainer } from "@testcontainers/rabbitmq";
import { Wait } from "testcontainers";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import amqp from "amqplib";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { assertTopology } from "../scripts/topology-assert.js";
import { contractsRoot } from "../src/schemas.js";
import { loadTopology } from "../src/topology.js";

describe("topology-assert against RabbitMQ 4 (FR-MSG-01, ADR-0003)", () => {
  let broker: StartedRabbitMQContainer;
  let url: string;

  beforeAll(async () => {
    broker = await new RabbitMQContainer("rabbitmq:4.4.1-management-alpine")
      // Ready when the AMQP listener is up, asked over HTTP: under kubedock (CI, ADR-0025) the followed log stream can end
      // before "Server startup complete" (pipelines 217, 218, 220), and a rabbitmq-diagnostics exec before the broker
      // starts would create the Erlang cookie as root.
      .withWaitStrategy(
        Wait.forHttp("/api/health/checks/port-listener/5672", 15672).withBasicCredentials("guest", "guest"),
      )
      .withStartupTimeout(180_000)
      .start();
    url = broker.getAmqpUrl();
  }, 180_000);

  afterAll(async () => {
    await broker?.stop();
  });

  it("asserts the full topology, and re-asserting is idempotent", async () => {
    const first = await assertTopology(url, false);
    const second = await assertTopology(url, false);
    const t = loadTopology();
    expect(first).toEqual({ exchanges: t.exchanges.length, queues: t.queues.length, bindings: t.bindings.length });
    expect(second).toEqual(first);
    await expect(assertTopology(url, true)).resolves.toEqual(first);
  });

  it("routes a published event to its consumer queue and the archive queue", async () => {
    const conn = await amqp.connect(url);
    const ch = await conn.createConfirmChannel();
    ch.publish("aegispulse.ingress", "txn.submitted", Buffer.from("{}"), { persistent: true, messageId: "probe" });
    await ch.waitForConfirms();
    const txn = await ch.checkQueue("orchestrator.txn.q");
    const archive = await ch.checkQueue("events.archive.q");
    expect(txn.messageCount).toBe(1);
    expect(archive.messageCount).toBe(1);
    await conn.close();
  });

  it("dead-letters to both the DLQ and the registry queue via the topic dlx", async () => {
    const conn = await amqp.connect(url);
    const ch = await conn.createConfirmChannel();
    ch.publish("aegispulse.dlx", "files.validation.q", Buffer.from("{}"), { persistent: true });
    await ch.waitForConfirms();
    expect((await ch.checkQueue("files.validation.q.dlq")).messageCount).toBe(1);
    expect((await ch.checkQueue("events.deadletter.q")).messageCount).toBe(1);
    await conn.close();
  });

  it("rejects a conflicting redeclaration (drift detection)", async () => {
    const conn = await amqp.connect(url);
    const ch = await conn.createChannel();
    ch.on("error", () => undefined);
    await expect(
      ch.assertQueue("orchestrator.txn.q", { durable: true, arguments: { "x-queue-type": "classic" } }),
    ).rejects.toThrow(/PRECONDITION_FAILED/);
    await conn.close().catch(() => undefined);
  });

  it("recreates an exchange whose type changed (aegispulse.retry direct → topic, ADR-0018); queues keep messages", async () => {
    await assertTopology(url, false);
    const conn = await amqp.connect(url);
    let ch = await conn.createConfirmChannel();
    // Simulate a broker declared before ADR-0018: retry as a direct exchange, with a message parked behind it.
    // The parking queue has no TTL: a real retry queue (at most 30 s) let the message expire on a slow runner
    // before the check (pipeline 241, the test took 36 s), which says nothing about the exchange swap.
    const parking = "topology-test.parked";
    await ch.deleteExchange("aegispulse.retry");
    await ch.assertExchange("aegispulse.retry", "direct", { durable: true });
    await ch.assertQueue(parking, { durable: true });
    await ch.bindQueue(parking, "aegispulse.retry", parking);
    ch.publish("aegispulse.retry", parking, Buffer.from("{}"), { persistent: true });
    await ch.waitForConfirms();
    await ch.close();

    await assertTopology(url, false);

    ch = await conn.createConfirmChannel();
    const parked = await ch.checkQueue(parking);
    expect(parked.messageCount).toBe(1); // the queue and its message survived the exchange swap
    await ch.deleteQueue(parking);
    // Topic now: exact-word keys still route to exactly one retry queue.
    ch.publish("aegispulse.retry", "orchestrator.txn.q.retry.1s", Buffer.from("{}"), { persistent: true });
    await ch.waitForConfirms();
    expect((await ch.checkQueue("orchestrator.txn.q.retry.1s")).messageCount).toBe(1);
    await ch.purgeQueue("orchestrator.txn.q.retry.1s");
    await conn.close();
  });

  it("L-3: svc_gateway may bind its SSE queue to its contract keys only (generated grants)", async () => {
    await assertTopology(url, false);
    const ctl = async (...args: string[]): Promise<string> => {
      const r = await broker.exec(["rabbitmqctl", ...args]);
      expect(r.exitCode, `rabbitmqctl ${args.join(" ")}: ${r.output}`).toBe(0);
      return r.output;
    };
    const grant = (file: string): string[][] =>
      readFileSync(join(contractsRoot, "generated", "broker", file), "utf8")
        .split("\n")
        .filter((l) => l.startsWith("svc_gateway "))
        .map((l) => l.split(" "));
    await ctl("add_user", "svc_gateway", "l3-probe-password");
    for (const [, configure, write, read] of grant("vhost-permissions.txt")) {
      await ctl("set_permissions", "-p", "/", "svc_gateway", configure ?? "^$", write ?? "^$", read ?? "^$");
    }
    for (const [, exchange, write, read] of grant("topic-permissions.txt")) {
      await ctl("set_topic_permissions", "-p", "/", "svc_gateway", exchange ?? "", write ?? "^$", read ?? "^$");
    }
    expect(await ctl("list_topic_permissions", "-p", "/")).toContain("svc_gateway");
    const asGateway = `amqp://svc_gateway:l3-probe-password@${broker.getHost()}:${String(broker.getMappedPort(5672))}`;
    const conn = await amqp.connect(asGateway);
    const ch = await conn.createChannel();
    const q = await ch.assertQueue("gateway.sse.l3-probe", { exclusive: true, autoDelete: true });
    await ch.bindQueue(q.queue, "aegispulse.domain", "case.#");
    await ch.bindQueue(q.queue, "aegispulse.enrichment", "file.status.changed");
    ch.on("error", () => undefined);
    await expect(ch.bindQueue(q.queue, "aegispulse.domain", "#")).rejects.toThrow(/ACCESS_REFUSED/);
    await conn.close().catch(() => undefined);
  });
});
