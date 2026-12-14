import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { contractsRoot } from "../src/schemas.js";
import { loadTopology, topologyViolations } from "../src/topology.js";

interface AsyncOp {
  "x-aegis-producer"?: string;
  channel: { $ref: string };
}
interface AsyncDoc {
  channels: Record<string, { address: string }>;
  operations: Record<string, AsyncOp>;
}

describe("RabbitMQ topology contract (PROJECT.md §5.5, ADR-0003)", () => {
  const t = loadTopology();

  it("is internally consistent (bindings, retry tiers, DLQs)", () => {
    expect(topologyViolations(t)).toEqual([]);
  });

  it("binds events.archive.q with # on all four domain exchanges (FR-EVT-01)", () => {
    const keys = t.bindings.filter((b) => b.queue === "events.archive.q").map((b) => `${b.exchange}:${b.routingKey}`);
    expect(keys.sort()).toEqual(
      ["aegispulse.domain:#", "aegispulse.enrichment:#", "aegispulse.ingress:#", "aegispulse.intelligence:#"].sort(),
    );
  });

  it("captures every dead letter in the registry via the topic dlx (FR-MSG-02)", () => {
    expect(t.exchanges.find((e) => e.name === "aegispulse.dlx")?.type).toBe("topic");
    expect(t.bindings).toContainEqual({ exchange: "aegispulse.dlx", queue: "events.deadletter.q", routingKey: "#" });
  });

  it("uses 1s/5s/30s retry tiers with TTL dead-lettering back to the source queue (FR-MSG-01)", () => {
    const rq = t.queues.find((q) => q.name === "orchestrator.txn.q.retry.5s");
    expect(rq?.arguments).toMatchObject({
      "x-message-ttl": 5000,
      "x-dead-letter-exchange": "",
      "x-dead-letter-routing-key": "orchestrator.txn.q",
    });
  });

  it("makes every work queue a quorum queue with a delivery-limit backstop", () => {
    for (const q of t.queues.filter((x) => x.role === undefined)) {
      expect(q.arguments, q.name).toMatchObject({ "x-queue-type": "quorum", "x-delivery-limit": 10 });
    }
  });

  it("detects a missing DLQ binding", () => {
    const broken = { ...t, bindings: t.bindings.filter((b) => b.queue !== "files.validation.q.dlq") };
    expect(topologyViolations(broken)).toContain(
      "files.validation.q: DLQ not bound on aegispulse.dlx with key files.validation.q",
    );
  });

  describe("broker principals (ADR-0018)", () => {
    const doc = parseYaml(
      readFileSync(join(contractsRoot, "asyncapi", "aegispulse.asyncapi.yaml"), "utf8"),
    ) as AsyncDoc;
    const fromAsyncApi = new Map<string, Set<string>>();
    for (const op of Object.values(doc.operations)) {
      const producer = op["x-aegis-producer"];
      if (producer === undefined) continue;
      const address = doc.channels[op.channel.$ref.split("/").pop() ?? ""]?.address ?? "";
      const name = `svc_${producer.replaceAll("-", "_")}`;
      fromAsyncApi.set(name, (fromAsyncApi.get(name) ?? new Set<string>()).add(address));
    }

    it("grants each principal exactly the routing keys AsyncAPI says it produces", () => {
      for (const p of t.principals) {
        const granted = new Set(p.publishes.flatMap((r) => r.routingKeys));
        expect([...granted].sort(), p.name).toEqual([...(fromAsyncApi.get(p.name) ?? new Set<string>())].sort());
      }
      for (const name of fromAsyncApi.keys()) expect(t.principals.map((p) => p.name)).toContain(name);
    });

    it("gives every work queue one owner and makes svc_events the only replayer", () => {
      expect(topologyViolations(t)).toEqual([]);
      expect(t.principals.filter((p) => p.replays === true).map((p) => p.name)).toEqual(["svc_events"]);
      expect(t.exchanges.find((e) => e.name === "aegispulse.retry")?.type).toBe("topic");
    });

    it("L-3: lets the SSE principal bind exactly its contract keys and publish nothing on the source exchanges", () => {
      const lines = readFileSync(join(contractsRoot, "generated", "broker", "topic-permissions.txt"), "utf8")
        .split("\n")
        .filter((l) => l.startsWith("svc_gateway "));
      expect(lines).toEqual([
        "svc_gateway aegispulse.domain ^$ ^(case\\.#|risk\\.evaluation\\.recorded)$",
        "svc_gateway aegispulse.enrichment ^$ ^(classification\\.finalized|doc\\.extraction\\.#|file\\.status\\.changed)$",
      ]);
      for (const line of lines) {
        const read = new RegExp(line.split(" ")[3] ?? "^$");
        expect(read.test("case.#") || read.test("doc.extraction.#")).toBe(true);
        for (const key of ["#", "ops.audit.*", "txn.submitted", "case.*", "case.opened.x"])
          expect(read.test(key), key).toBe(false);
      }
    });

    it("detects a queue without an owner and a second replayer", () => {
      const broken = structuredClone(t);
      broken.principals = broken.principals.filter((p) => p.name !== "svc_cases");
      broken.principals.push({ name: "svc_x", service: "x", queuePrefix: null, replays: true, publishes: [] });
      const v = topologyViolations(broken);
      expect(v.some((m) => m.includes("cases.audit-ingest.q: no principal owns"))).toBe(true);
      expect(v.some((m) => m.startsWith("only svc_events may replay"))).toBe(true);
    });
  });
});
