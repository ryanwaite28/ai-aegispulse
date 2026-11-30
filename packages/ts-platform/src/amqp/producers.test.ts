import { describe, expect, it } from "vitest";
import {
  basePrincipal,
  connectionUser,
  contractProducerPolicy,
  effectiveProducer,
  producerAllowed,
  producerPolicy,
  routingMatches,
} from "./producers.js";

const policy = producerPolicy([
  {
    name: "svc_registry",
    queuePrefix: null,
    publishes: [{ exchange: "aegispulse.domain", routingKeys: ["registry.user.changed"] }],
  },
  {
    name: "svc_cases",
    queuePrefix: "cases",
    publishes: [{ exchange: "aegispulse.domain", routingKeys: ["case.opened", "notification.requested"] }],
  },
  {
    name: "svc_events",
    queuePrefix: "events",
    replays: true,
    publishes: [{ exchange: "aegispulse.enrichment", routingKeys: ["notification.requested"] }],
  },
]);

describe("producer authentication (ADR-0018)", () => {
  it("compares base principals so per-environment user suffixes never matter", () => {
    expect(basePrincipal("svc_cases-dev")).toBe("svc_cases");
    expect(basePrincipal("svc_data_intel")).toBe("svc_data_intel");
    expect(basePrincipal("guest")).toBe("guest");
    expect(connectionUser("amqp://svc_cases-dev:p%40ss@rabbitmq:5672/aegispulse-dev")).toBe("svc_cases-dev");
  });

  it("attributes an original delivery to its broker-verified user_id, ignoring any header", () => {
    expect(effectiveProducer(policy, "svc_cases", "svc_registry", "svc_events")).toBe("svc_registry");
    expect(effectiveProducer(policy, "svc_cases", "svc_registry-dev", undefined)).toBe("svc_registry");
  });

  it("trusts x-aegis-producer only when the consumer itself (retry) or a replayer republished", () => {
    expect(effectiveProducer(policy, "svc_cases", "svc_cases", "svc_registry")).toBe("svc_registry"); // own retry
    expect(effectiveProducer(policy, "svc_cases-dev", "svc_cases-dev", "svc_registry-dev")).toBe("svc_registry");
    expect(effectiveProducer(policy, "svc_cases", "svc_events", "svc_registry", "dl-1")).toBe("svc_registry"); // DLQ replay
    // M-1: a replayer vouching for someone else without naming the dead letter is nobody.
    expect(effectiveProducer(policy, "svc_cases", "svc_events", "svc_registry")).toBe("");
    expect(effectiveProducer(policy, "svc_cases", "svc_events", "svc_registry", "")).toBe("");
    // Self (own retry) needs no replay id.
    expect(effectiveProducer(policy, "svc_cases", "svc_cases", "svc_registry")).toBe("svc_registry");
    expect(effectiveProducer(policy, "svc_cases", "svc_files", "svc_registry")).toBe("svc_files"); // not a carrier
    // No header: the sender itself (a runtime consuming its own events), still subject to the event-type check.
    expect(effectiveProducer(policy, "svc_cases", "svc_cases", undefined)).toBe("svc_cases");
    expect(effectiveProducer(policy, "svc_cases", "svc_events", "")).toBe("svc_events");
  });

  it("a delivery without user_id is attributable to no one", () => {
    expect(effectiveProducer(policy, "svc_cases", undefined, "svc_registry")).toBe("");
    expect(producerAllowed(policy, "", "registry.user.changed")).toBe(false);
  });

  it("allows only the contract's producers per event type", () => {
    expect(producerAllowed(policy, "svc_registry", "registry.user.changed")).toBe(true);
    expect(producerAllowed(policy, "svc_cases", "registry.user.changed")).toBe(false);
    expect(producerAllowed(policy, "svc_cases", "notification.requested")).toBe(true);
    expect(producerAllowed(policy, "svc_events", "notification.requested")).toBe(true);
    expect(producerAllowed(policy, "svc_registry", "unknown.event")).toBe(false);
  });

  it("loads the real contract: txn.submitted only from ingestion, registry.* only from registry", () => {
    const real = contractProducerPolicy();
    expect([...(real.allowed.get("txn.submitted") ?? [])]).toEqual(["svc_ingestion"]);
    expect([...(real.allowed.get("registry.user.changed") ?? [])]).toEqual(["svc_registry"]);
    expect([...real.replayers]).toEqual(["svc_events"]);
  });

  it("requires routing key = eventType straight from an event exchange; retry/replay copies come via the default exchange", () => {
    expect(routingMatches("aegispulse.intelligence", "ops.audit.file_deleted", "ops.audit.file_deleted")).toBe(true);
    expect(routingMatches("aegispulse.intelligence", "ops.audit.file_deleted", "doc.file.ready")).toBe(false);
    expect(routingMatches("", "files.validation.q", "file.uploaded")).toBe(true); // TTL dead-letter back
  });
});
