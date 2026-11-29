// Typed view of topology/aegispulse.topology.json plus invariant checks (ADR-0003).
import { join } from "node:path";
import { contractsRoot, readJson } from "./schemas.js";

export interface Exchange {
  name: string;
  type: "topic" | "direct" | "fanout";
  durable: boolean;
  description?: string;
}
export interface Queue {
  name: string;
  owner: string;
  type: "quorum" | "classic";
  durable: boolean;
  prefetch?: number;
  retryTiers?: Array<"1s" | "5s" | "30s">;
  deadLetterQueue?: string | null;
  role?: "retry" | "dlq" | "delay";
  arguments: Record<string, string | number | boolean>;
  fr?: string[];
}
export interface Binding {
  exchange: string;
  queue: string;
  routingKey: string;
}
/** A broker principal (ADR-0018): what it may publish, and the queue-name prefix it owns. */
export interface Principal {
  name: string;
  service: string;
  queuePrefix: string | null;
  replays?: boolean;
  publishes: Array<{ exchange: string; routingKeys: string[] }>;
}
export interface Topology {
  version: string;
  exchanges: Exchange[];
  queues: Queue[];
  bindings: Binding[];
  principals: Principal[];
}

export function loadTopology(): Topology {
  return readJson(join(contractsRoot, "topology", "aegispulse.topology.json")) as Topology;
}

/** Returns a list of invariant violations; empty means the topology is internally consistent. */
export function topologyViolations(t: Topology): string[] {
  const errors: string[] = [];
  const exchanges = new Set(t.exchanges.map((e) => e.name));
  const queues = new Map(t.queues.map((q) => [q.name, q]));
  if (queues.size !== t.queues.length) errors.push("duplicate queue names");
  for (const b of t.bindings) {
    if (!exchanges.has(b.exchange)) errors.push(`binding to unknown exchange ${b.exchange}`);
    if (!queues.has(b.queue)) errors.push(`binding of unknown queue ${b.queue}`);
  }
  for (const q of t.queues) {
    if (q.role !== undefined) continue;
    if (q.type !== "quorum") errors.push(`${q.name}: work queues must be quorum`);
    if (q.prefetch === undefined) errors.push(`${q.name}: prefetch required`);
    for (const tier of q.retryTiers ?? []) {
      const rq = queues.get(`${q.name}.retry.${tier}`);
      if (rq === undefined) errors.push(`${q.name}: missing retry queue for ${tier}`);
      else if (rq.arguments["x-dead-letter-routing-key"] !== q.name)
        errors.push(`${rq.name}: must dead-letter back to ${q.name}`);
    }
    const owners = t.principals.filter((p) => p.queuePrefix !== null && q.name.startsWith(`${p.queuePrefix}.`));
    if (owners.length === 0) errors.push(`${q.name}: no principal owns this queue prefix`);
    else if (owners.length > 1) errors.push(`${q.name}: several principals' prefixes match`);
    else if (owners[0]?.service !== q.owner)
      errors.push(`${q.name}: owner ${q.owner} but prefix belongs to ${owners[0]?.service ?? "?"}`);
    if (q.deadLetterQueue != null) {
      if (!queues.has(q.deadLetterQueue)) errors.push(`${q.name}: missing DLQ ${q.deadLetterQueue}`);
      const bound = t.bindings.some(
        (b) => b.exchange === "aegispulse.dlx" && b.queue === q.deadLetterQueue && b.routingKey === q.name,
      );
      if (!bound) errors.push(`${q.name}: DLQ not bound on aegispulse.dlx with key ${q.name}`);
    }
  }
  const names = new Set<string>();
  const prefixes = new Set<string>();
  for (const p of t.principals) {
    if (names.has(p.name)) errors.push(`duplicate principal ${p.name}`);
    names.add(p.name);
    if (p.queuePrefix !== null) {
      if (prefixes.has(p.queuePrefix)) errors.push(`queue prefix ${p.queuePrefix} has two owners`);
      prefixes.add(p.queuePrefix);
    }
    for (const r of p.publishes) {
      if (!exchanges.has(r.exchange)) errors.push(`${p.name}: publishes to unknown exchange ${r.exchange}`);
      if (r.exchange === "aegispulse.retry" || r.exchange === "aegispulse.dlx")
        errors.push(`${p.name}: retry/dlx grants come from queuePrefix, not publishes`);
    }
  }
  const replayers = t.principals.filter((p) => p.replays === true).map((p) => p.name);
  if (replayers.join() !== "svc_events") errors.push(`only svc_events may replay (ADR-0018), got ${replayers.join()}`);
  return errors;
}

/** Concrete (wildcard-free) routing keys bound on the four domain exchanges. */
export function concreteRoutingKeys(t: Topology): string[] {
  const domain = new Set([
    "aegispulse.ingress",
    "aegispulse.enrichment",
    "aegispulse.domain",
    "aegispulse.intelligence",
  ]);
  return [
    ...new Set(t.bindings.filter((b) => domain.has(b.exchange) && !/[#*]/.test(b.routingKey)).map((b) => b.routingKey)),
  ].sort();
}
